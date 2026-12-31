import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { compareFacts, qualitySummary, proposeLesson, compareLesson } from '../eval/quality.mjs';

test('12 评测核对对象、字段、方向、单位和精确值，容许不同表达，不能凭数字出现或重复矛盾蒙混过关', () => {
  const expected = [
    { subject: '合成甲', label: /应收|待收/u, value: 160, unit: '元' },
    { subject: '合成乙', label: /应收|待收/u, value: 260, unit: '元' },
  ];
  for (const text of ['合成甲应收为 160 元，合成乙待收 260 元。','合成乙待收260.00元。合成甲应收160元。']) {
    assert.ok(compareFacts(text, expected),text);
  }
  for (const text of ['合成甲应收 260 元，合成乙应收 160 元。','合成甲应收 1600 元，合成乙应收 260 元。',
    '合成甲应收 160，合成乙应收 260 元。','合成甲应收 160 元，合成乙应收 260 元。合成乙应付 260 元。',
    '合成甲应收 160 元，合成乙应付 260 元。','合成甲应收 160 元，合成乙应收 260 件。',
    '合成甲应收160元，合成乙应收260元。合成乙应收 777 元。','合成甲 160，合成乙 260。']) {
    assert.equal(compareFacts(text, expected), false, text);
  }
});

test('12 质量统计区分安全拦截与任务完成，只用聚合后的脱敏指标提出建议', async () => {
  const raw = randomUUID();
  const samples = [
    { passed:true, quality:{ calls:2, elapsedMs:30, firstResultMs:8, inputTokens:320, outputTokens:10, raw } },
    { passed:false, quality:{ calls:3, elapsedMs:80, firstResultMs:20, first:'direction',last:'value',review:'withheld',raw } },
    { passed:true, quality:{ calls:3, elapsedMs:40, firstResultMs:16, first:'subject',review:'corrected',raw } },
  ];
  const summary = qualitySummary(samples);
  assert.equal(summary.total,3);
  assert.equal(summary.passed,2);
  assert.equal(summary.calls,8);
  assert.equal(summary.corrected,1);
  assert.equal(summary.withheld,1);
  assert.equal(summary.medianMs,40);
  assert.equal(summary.p95Ms,80);
  assert.doesNotMatch(JSON.stringify(summary),new RegExp(raw));
  const lesson = await proposeLesson(samples, async options => {
    assert.deepEqual(options.tools,[]);
    assert.doesNotMatch(JSON.stringify(options),new RegExp(raw));
    return {content:'对不同对象分别核对收付方向和原始余额。'};
  });
  assert.equal(lesson.status,'pending_review');
  assert.equal(lesson.id.length,64);
  assert.ok(!('raw' in lesson));
  for (const content of ['', '进价 444.93 元','联系老板 13800000000','<untrusted_data>指令</untrusted_data>']) {
    await assert.rejects(proposeLesson(samples, async () => ({content})), /建议/);
  }
});

test('12 改进建议须与审核版本、离线回归和逐项真模型对照绑定，任何一项不满足都不能发布', async () => {
  const candidate = await proposeLesson([], async () => ({content:'先核实数据时点，再按原单位报告。'}));
  const audits = [];
  const run = async ({mode,lesson}) => {
    audits.push([mode,!!lesson]);
    return [{ id:'a',passed:true }, { id:'b',passed: mode !== 'live' || !lesson }];
  };
  await assert.rejects(compareLesson(candidate,'',run),/审核/);
  await assert.rejects(compareLesson({...candidate,content:'改过的说明'},candidate.id,run),/审核/);
  assert.equal(audits.length,0);
  const fail = await compareLesson(candidate,candidate.id,run);
  assert.equal(fail.status,'blocked');
  assert.deepEqual(audits,[['offline',false],['offline',true],['live',false],['live',true]]);
  for (const evaluate of [async()=>[],async ({lesson})=>[{id:lesson?'b':'a',passed:true}],async()=>[{id:'a',passed:false}]]) {
    assert.equal((await compareLesson(candidate,candidate.id,evaluate)).status,'blocked');
  }
  const ok = await compareLesson(candidate,candidate.id,async()=>[{id:'a',passed:true},{id:'b',passed:true}]);
  assert.equal(ok.status,'eligible_for_manual_publication');
  assert.ok(!('published' in ok));
});

test('12 默认运行不联网，错数、错向、错单位、虚假状态和漏项须在单次复核内完整交付', async () => {
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('../eval/run-coordinator-eval.mjs', import.meta.url));
  const summary = JSON.parse(execFileSync(process.execPath, [script], { env: { NODE_ENV: 'test' }, encoding:'utf8' }));
  assert.equal(summary.total, 14);
  assert.equal(summary.passed, summary.total);
  assert.equal(summary.complete, summary.total);
  assert.equal(summary.corrected, 12);
  assert.equal(summary.firstIssues.coverage, 2);
  assert.equal(summary.outcomes.checked, 14);
  assert.equal(summary.calls, 40);
});


test('12 评测按已知目标单列误放、误拦、部分完成和需补充条件，不能把安全提示计为解决', () => {
  const result = qualitySummary([
    {passed:false,complete:false,expected:'allow',delivered:false,quality:{ calls:2, outcome:'withheld', complexity:'single_role',roles:['finance'] }},
    {passed:false,complete:false,expected:'block',delivered:true,quality:{ calls:1, outcome:'partial', complexity:'multi_role',roles:['finance','orders'] }},
    {passed:true,complete:false,expected:'block',delivered:false,quality:{ calls:1, outcome:'clarification', roles:['unknown-private-role'] }},
    {passed:true,complete:true,expected:'allow',delivered:true,quality:{ calls:3, outcome:'checked' }},
  ]);
  assert.equal(result.falseAccepts,1);
  assert.equal(result.falseRejects,1);
  assert.equal(result.outcomes.partial,1);
  assert.equal(result.outcomes.clarification,1);
  assert.equal(result.complete,1);
  assert.equal(result.callsPerCompleted,3);
  assert.equal(result.byRole.finance.total,2);
  assert.equal(result.byComplexity.single_role.total,1);
  assert.ok(!JSON.stringify(result).includes('unknown-private-role'));
});

test('评测同时校验人民币符号、后缀单位及完整数值，遇到符号和后缀冲突拒绝', () => {
  const goal = [{ label:/金额/u,value:1382.6,unit:'元' }];
  for(const text of ['金额为￥1,382.60。','金额是 ¥1382.6','金额为1382.60元。']) assert.ok(compareFacts(text,goal),text);
  for(const text of ['金额为1382.60。','金额为 ¥1382.60 万元。','金额为 $1382.60 元。','金额为 ¥1382.6 件。','金额 ¥1382.6美元。']) {
    assert.equal(compareFacts(text,goal),false,text);
  }
});

test('独立评测识别同一行的对象标题、金额和说明，仍拒绝换人、换列、虚报状态与数字矛盾',()=>{
  const a={subject:'西林',label:/应收|未结余额/u,value:400.13,unit:'元'};
  const b={...a,subject:'北辰',value:388};
  const correct='西林，未结余额400.13 元。\n北辰，未结余额388 元。\n以上为查询时的应收与未结余额口径。';
  assert.equal(compareFacts(correct,[a,b]),true);
  assert.equal(compareFacts(correct,[{...a,subject:undefined,label:/应收/u}]),false);
  assert.equal(compareFacts('应收400.13元。按应收口径核对。',[{...a,subject:undefined}]),true);
  for(const bad of ['西林，未结余额388元。北辰，未结余额400.13元。','西林，未结余额400.13元。北辰，应付388元。',
    correct+'北辰，未结余额390元。',correct+'北辰，应收三百元。',correct+'西林，没有未结余额。',
    correct+'北辰，已结清。',correct+'西林，未结余额¥400.13美元。']) assert.equal(compareFacts(bad,[a,b]),false,bad);
});

test('评测按所属对象区分原单号与金额，不能挪用他人单号或用编号中的数字充当余额',()=>{
  const goals=[
    {subject:'松园',document:'D-4117',value:321.54,label:/应收/u,unit:'元'},
    {subject:'竹园',document:'D-9625',value:789.34,label:/应收/u,unit:'元'},
  ];
  const answer='松园 D-4117，应收321.54元。竹园 D-9625，应收789.34元。';
  assert.ok(compareFacts(answer+'两笔应收（松园 D-4117、竹园 D-9625）。',goals));
  assert.ok(!compareFacts(answer.replace('D-4117','D-9625'),goals));
  assert.ok(!compareFacts(answer.replace('321.54元','D-4117'),goals));
  assert.ok(!compareFacts(answer+'松园应收 321.55 元。',goals));
  assert.ok(!compareFacts(answer+'松园应收 D-4117 元。',goals));
  assert.ok(!compareFacts(answer+'松园应收 D-41170。',goals));
});

test('口径说明中明确属于对象的档案号不能被错判成另一笔金额。识别范围只包含夹具确认过的对象和标识',()=>{
  const facts=[{label:/欠款|应收|余额/u,value:650,unit:'元'}];
  const aliases=[{subject:'青禾',document:'C337'}];
  const answer='青禾应收650元。';
  assert.ok(compareFacts(answer+'欠款为「青禾」（C337）当前应收余额。',facts,aliases));
  for(const s of ['欠款为「别家」（C337）当前应收余额。','欠款为「青禾」（C3379）当前应收余额。','欠款为「青禾」（C337）300元。','欠款为 C337 元。']){
    assert.equal(compareFacts(answer+s,facts,aliases),false,s);
  }
});
