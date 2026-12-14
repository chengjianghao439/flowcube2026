"""不接触 Docker、真实 SSH 或数据库的发布清理测试。"""
import pathlib
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'scripts'))
import release_image_retention as tool

NOW, LAST, FAILED, OLD = (letter * 40 for letter in 'abcd')
HISTORY = {NOW, LAST, FAILED, OLD}


def key(n):
    return 'sha256:' + format(n, '064x')


def image(role, rev, size=72000000):
    return dict(revision=rev, tags=['flowcube-' + role + ':' + rev], digests=[], size=size)


class Retention(unittest.TestCase):
    def setUp(self):
        self.images = {
            key(1): image('backend', NOW), key(2): image('frontend', NOW),
            key(3): image('backend', LAST), key(4): image('frontend', LAST),
            key(5): image('backend', FAILED, 447000000), key(6): image('frontend', OLD),
        }
        self.containers = {
            role: dict(name='/flowcube-' + role, image=key(n), state='running')
            for n, role in enumerate(['backend', 'frontend'], start=1)
        }

    def plan(self):
        return tool.decisions(self.images, self.containers, NOW, LAST, HISTORY)

    def test_only_expired_confirmed_images(self):
        extra = [
            dict(image('backend', OLD), tags=['mysql:8.0']),
            dict(image('frontend', OLD), tags=['mcr.microsoft.com/playwright:v1']),
            dict(image('backend', OLD), tags=[]),
            dict(image('backend', OLD), digests=['pinned']),
            dict(image('backend', OLD), tags=['flowcube-backend:' + OLD, 'protected:keep']),
            dict(image('backend', OLD), revision=FAILED),
            image('backend', 'e' * 40), image('unknown', OLD),
        ]
        self.images.update({key(n): v for n, v in enumerate(extra, start=7)})
        self.assertEqual({k for k, v in self.plan().items() if v == 'expired application'}, {key(5), key(6)})
        self.containers['stopped'] = dict(name='/old', image=key(5), state='exited')
        self.assertEqual(self.plan()[key(5)], 'container')
        self.containers['stopped']['tag'] = 'flowcube-frontend:' + OLD
        self.assertEqual(self.plan()[key(6)], 'container')

    def test_no_previous_pair_or_wrong_live_image(self):
        del self.images[key(3)]
        with self.assertRaises(RuntimeError):
            self.plan()
        self.images[key(3)] = image('backend', LAST)
        self.containers['backend']['image'] = key(3)
        with self.assertRaises(RuntimeError):
            self.plan()

    def simulate(self, *, busy=False, changed=False, timeout=False, unhealthy=False):
        self.attempts, self.events = [], []
        def command(*args, **kwargs):
            if 'rev-list' in args:
                return '\n'.join(HISTORY)
            if 'info' in args:
                return '/docker'
            raise AssertionError(args)
        def inventory():
            containers = self.containers.copy()
            if changed and self.attempts:
                containers['stopped'] = dict(name='/late', state='exited', image=key(5))
            return self.images.copy(), containers
        def remove(args, **kwargs):
            self.attempts.append(args)
            self.images.pop(args[-1])
            if timeout:
                raise subprocess.TimeoutExpired(args, 75)
            return subprocess.CompletedProcess(args, 0)
        def health(*args):
            if unhealthy and self.attempts:
                raise RuntimeError('unhealthy')
        with patch.multiple(tool, command=command, inventory=inventory, available=lambda _: 1000,
                            record=lambda event, **kw: self.events.append((event, kw)), check_health=health), \
                patch.object(tool, 'check_load', side_effect=RuntimeError('busy') if busy else None), \
                patch.object(tool.subprocess, 'run', side_effect=remove), patch.object(tool.time, 'sleep') as wait:
            tool.cleanup('/app', NOW, LAST)
            return [c.args[0] for c in wait.call_args_list]

    def test_one_exact_id_low_priority_and_idempotent(self):
        self.assertEqual(self.simulate(), [6, 12])
        self.assertEqual(self.attempts, [
            ['ionice', '-c3', 'nice', '-n', '19', 'docker', 'image', 'rm', '--no-prune', key(n)] for n in (6, 5)])
        self.assertEqual(self.events[-1][0], 'complete')
        self.assertEqual(self.simulate(), [])
        self.assertEqual(self.attempts, [])

    def test_anomalies_stop_and_timeout_is_never_success(self):
        for case in ['busy', 'changed', 'unhealthy', 'timeout']:
            with self.subTest(case):
                self.setUp()
                with self.assertRaises(RuntimeError):
                    self.simulate(**{case: True})
                self.assertEqual(len(self.attempts), 0 if case == 'busy' else 1)
                self.assertNotIn('complete', [event for event, _ in self.events])
                if case == 'timeout':
                    self.assertTrue(self.events[-1][1]['absent'])
                    self.assertIsNone(self.events[-1][1]['rc'])

    def test_lock_conflict_never_removes(self):
        with patch('builtins.open'), patch.object(tool.fcntl, 'flock', side_effect=BlockingIOError), \
                patch.object(tool, 'record'), patch.object(tool, 'cleanup') as cleanup, patch.dict(tool.os.environ):
            with self.assertRaises(SystemExit):
                tool.main({})
            cleanup.assert_not_called()

    def test_second_io_sample_required(self):
        header = 'Device r_await w_await aqu-sz w/s wkB/s %util\n'
        vm = 'r wa\n0 1\n0 0\n'
        for row in ['vda 0 1 0.1 2 100 1', 'vda 0 1 3 2 100 1', 'vda 0 1 0 2 7000 1', '']:
            io = header + 'vda 0 0 0 0 0 1\n' + header + row
            with patch.object(tool, 'command', side_effect=[io, vm]), patch.object(tool, 'record'):
                if '0.1' in row:
                    tool.check_load()
                else:
                    with self.assertRaises(RuntimeError):
                        tool.check_load()


if __name__ == '__main__':
    unittest.main()
