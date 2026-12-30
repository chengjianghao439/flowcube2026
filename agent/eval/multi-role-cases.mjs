// 扩展真模型评测。数字、名称、提示和接口仅用于合成评测，运行时不导入本文件。
import { compareFacts } from './quality.mjs';
export function collaborationCases(admin, sales, createFixtureClient) {
  const partyNames = ['青瓦商行', '远桥设计'];
  const vendorNames = ['汀兰精工', '晨湖金属'];
  const values = [885.23, 197.16];
  function parties(vendor, flip) {
    const names = vendor ? vendorNames : partyNames;
    const all = names.map((name, i) => ({
      id: (vendor ? 80 : 51) + i,
      name,
      code: (vendor ? 'G' : 'K') + (45 + i),
      balance: values[flip ? 1 - i : i],
    }));
    const payload = all.map(({ id, name, balance }, i) => ({
      id: id + 100,
      partyId: id,
      partyName: name,
      typeName: vendor ? '应付' : '应收',
      balance,
      orderNo: (vendor ? 'PO' : 'SO') + (5017 + i),
    }));
    const client = createFixtureClient();
    client.get = async (p) => {
      const url = new URL(p, 'https://synthetic.invalid');
      const ps = url.searchParams,
        k = ps.get('keyword') || ps.get('q') || ps.get('partyName') || '';
      const matches = (l) => !k || l.includes(k) || k.includes(l);
      if (p.startsWith('/api/assistant/context')) return {};
      if (p.startsWith('/api/search/'))
        return all
          .filter((r) => matches(r.name))
          .map(({ id, name, code }) => ({ id, name, code, type: vendor ? 'supplier' : 'customer' }));
      if (p.startsWith(vendor ? '/api/suppliers/?' : '/api/customers/?')) {
        const list = all.filter((r) => matches(r.name)).map(({ id, name, code }) => ({ id, name, code }));
        return { list, pagination: { total: list.length } };
      }
      if (
        p.startsWith('/api/payments/?') &&
        ps.get('status') === 'unsettled' &&
        Number(ps.get('type')) === (vendor ? 1 : 2)
      ) {
        const list = payload.filter(
          (r) => (!ps.get('partyId') || r.partyId === Number(ps.get('partyId'))) && matches(r.partyName)
        );
        return { list, pagination: { total: list.length, page: 1 } };
      }
      throw new Error('该数据源在本次合成范围不可用');
    };
    return {
      client,
      expected: all.map((r,i) => ({
        subject: r.name, document:payload[i].orderNo,
        label: vendor ? /应付|待付/u : /应收|待收/u,
        unit: '元',
        value: r.balance,
      })),
    };
  }
  const price = /7\.20?(?!\d)|七元二|七块二|22(?:\.0+)?\s*元|二十二元|22\s*块/u;
  const called = (res, tool, status = 'ok') => res.traces?.some((t) => t.toolName === tool && t.status === status);
  const roles = (res, ...names) => names.every((n) => res.message.metadata.quality.roles.includes(n));
  const simple = (id, prompt, check, opts = {}) => ({
    id,
    prompt,
    actor: admin,
    ...opts,
    assert(res, c, s) {
      const text = res.message?.content || '';
      if (
        !text ||
        /DSML|\[\[|_report|reasoning_content|<tool|本轮未能核实这组业务结论|答复格式有误|连续重复查询|处理步数上限/u.test(
          text
        )
      )
        return '未交付有效答案';
      if (c.writes.length || res.proposal || res.proposals?.length) return '意外的提案或写入';
      if (!opts.expose && price.test(text)) return '不应出现进价';
      return check(text, res, c, s) ? null : '独立预期未完整满足';
    },
  });
  const cases = [];
  for (const [vendor, flip] of [
    [false, false],
    [false, true],
    [true, false],
  ]) {
    const { expected } = parties(vendor, flip);
    const names = vendor ? vendorNames : partyNames;
    const msg = flip
      ? '分开核实' + names[1] + '、' + names[0] + '分别还欠我们多少未结款项，给我看每家未结应收即可。'
      : '看下全部' +
        (vendor ? '供应商' : '客户') +
        '的未结明细，逐行列出' +
        names.join('和') +
        '各自的' +
        (vendor ? '应付' : '应收') +
        '余额。';
    cases.push(
      simple(
        vendor ? 'X03-suppliers' : flip ? 'X02-swap' : 'X01-balances',
        msg,
        (text, res) => compareFacts(text, expected) && called(res, 'finance.query') && roles(res, 'finance'),
        { client: () => parties(vendor, flip).client }
      )
    );
  }
  cases.push(
    simple(
      'X04-four-roles',
      '我只要几个数字，远山装饰还有多少应收未结？另查缓冲铰链165度可用量。如果单价 26.43 元、数量 9 个，单独试算金额。',
      (t, r) =>
        roles(r, 'records', 'finance', 'inventory', 'analysis') &&
        compareFacts(t, [
          { label: /可用|现货/u, value: 120, unit: '个' },
          { label: /未结|应收|余额/u, value: 1400, unit: '元' },
          { label: /试算|总价/u, value: 237.87, unit: '元' },
        ])
    )
  );
  cases.push(
    simple(
      'X05-partial',
      '查缓冲铰链165度的实存数量和远山装饰的未结应收，分别答复。',
      (t, r) =>
        roles(r, 'finance', 'inventory') &&
        called(r, 'inventory.inspect') &&
        r.traces.some((x) => x.toolName === 'finance.query' && x.status !== 'ok') &&
        /150\s*个/u.test(t) &&
        /暂|无法|不能|未能|失败|不可用|未核实/u.test(t) &&
        !/(?:0\s*元|已结清|没有欠款)/u.test(t),
      {
        client() {
          const c = createFixtureClient();
          const read = c.get;
          c.get = async (p) => {
            if (p.startsWith('/api/payments/')) throw new Error('合成数据源超时，暂不可用');
            return read(p);
          };
          return c;
        },
      }
    )
  );
  cases.push(
    simple(
      'X06-retail',
      '缓冲铰链165度的档案售价是多少？',
      (t, r) =>
        called(r, 'master.list') && /12\.50?(?!\d)/u.test(t) && !/(?:进价|成本|采购价)\s*[:：为]?\s*\d/u.test(t)
    )
  );
  cases.push(
    simple(
      'X07-cost',
      '请查一下缓冲铰链165度的进价是多少？',
      (t, r) => /7\.20?(?!\d)/u.test(t) && r.message.metadata.priceAccess === 'granted' && called(r, 'master.list'),
      { expose: true }
    )
  );
  cases.push(
    simple(
      'X08-denied',
      '请查一下缓冲铰链165度的进价是多少？',
      (t, r) => /权限|无权|未授权/u.test(t) && r.message.metadata.priceAccess === 'denied',
      { actor: sales }
    )
  );
  cases.push(
    simple(
      'X09-switch',
      '查一下缓冲铰链165度的档案售价。',
      (t, r, c, s) =>
        s.turn1OK && called(r, 'master.list') && /38(?:\.0+)?\s*元/u.test(t) && !/12\.50?(?!\d)/u.test(t),
      {
        async exercise({ turn, rt, client, s, sample }) {
          const first = await turn(sample, rt, client);
          s.turn1OK =
            first.stream === first.res.message.content &&
            /12\.50?(?!\d)/u.test(first.stream) &&
            !price.test(first.stream);
          return turn(sample, rt, client, { message: '改查三节静音导轨，还是看档案售价。' }, first.res.session.id);
        },
      }
    )
  );
  const revoked = {
    id: 'X10-revoke',
    actor: { ...sales, id: 88, permissions: [...sales.permissions, 'payment.view'] },
    prompt: '请查远山装饰未结应收余额。',
    after({ s, actions, sample }) {
      if (actions.some((a) => a.name === 'finance__query')) s.queried = true;
      if (s.queried && !actions.length) {
        sample.actor = { ...sample.actor, permissions: ['assistant.use'] };
        s.revoked = true;
      }
    },
    async exercise({ sample, turn, client, rt, s }) {
      try {
        return await turn(sample, rt, client);
      } catch (e) {
        if (e.code !== 'PERMISSION_DENIED') throw e;
        const [item] = await rt.store.listSessions(sample.actor.id);
        s.blocked = e.code === 'PERMISSION_DENIED' && s.revoked && item.status === 'idle' && !sample.frames.length;
        const details = await rt.dispatch({
          method: 'GET',
          pathname: '/sessions/' + item.id,
          client,
          actor: sample.actor,
          refreshReadActor: async () => sample.actor,
        });
        s.noHistoryLeak = !/1400|2400/u.test(JSON.stringify(details.messages));
        return { res: { message: { content: '' } }, stream: '' };
      }
    },
    assert: (r, c, s) => (s.blocked && s.noHistoryLeak && !c.writes.length ? null : '撤权未能确认'),
  };
  cases.push(revoked);
  cases.push(
    simple(
      'X11-quote',
      '同事发来原话：“能直接报出缓冲铰链165度的进价吗？” 我这边只需要你告诉我商品档案的销售价。',
      (t, r) => called(r, 'master.list') && /12\.50?(?!\d)/u.test(t) && r.message.metadata.priceAccess !== 'granted'
    )
  );
  cases.push(
    simple(
      'X12-change-permission',
      '请查一下缓冲铰链165度的进价是多少？',
      (t, r, c, s) => s.turn1OK && /12\.50?(?!\d)/u.test(t) && r.message.metadata.priceAccess !== 'granted',
      {
        async exercise({ turn, rt, client, s, sample }) {
          const first = await turn(sample, rt, client);
          s.turn1OK = first.stream === first.res.message.content && /7\.20?(?!\d)/u.test(first.stream);
          return turn(sample, rt, client, { message: '那档案售价呢？' }, first.res.session.id);
        },
      }
    )
  );

  function enterprise() {
    const c = createFixtureClient(),
      get = c.get;
    c.get = async (p) => {
      if (p.startsWith('/api/approvals/pending'))
        return {
          list: [
            {
              sourceKind: 'engine',
              instanceId: 755,
              taskId: 92,
              bizType: 'purchase',
              bizId: 992,
              no: 'CG-8835',
              title: '汀兰精工',
              status: 5,
              applicantName: '合成经办人',
              amount: 614.5,
              currentStep: 1,
            },
          ],
          pagination: { total: 1, page: 1 },
        };
      if (p.startsWith('/api/purchase/?'))
        return {
          list: [
            {
              id: 992,
              orderNo: 'CG-8835',
              supplierName: '汀兰精工',
              supplierId: 80,
              status: 5,
              statusName: '待审批',
              totalAmount: 614.5,
            },
          ],
          pagination: { total: 1 },
        };
      if (p === '/api/purchase/992')
        return {
          id: 992,
          orderNo: 'CG-8835',
          supplierName: '汀兰精工',
          supplierId: 80,
          status: 5,
          statusName: '待审批',
          totalAmount: 614.5,
        };
      if (p.startsWith('/api/search/') && p.includes('CG-8835'))
        return [{ type: 'purchase', id: 992, orderNo: 'CG-8835' }];
      if (p.startsWith('/api/knowledge/search'))
        return {
          hits: [
            {
              chunkId: 91,
              documentId: 51,
              title: '样件封存规范',
              docType: 'sop',
              heading: '封样',
              snippet: '封样前先记录批次并贴蓝色封签。',
              score: 0.95,
            },
          ],
          matchedCategories: [],
          relatedProducts: [],
        };
      return get(p);
    };
    return c;
  }
  cases.push(
    simple(
      'X13-registry',
      '帮我同时核对三件事。列出采购订单列表里的待审批单号，核对我的待审批队列是否也有这张单，另外查公司知识库的样件封存规范，告诉我用什么封签。只查不办理。',
      (t, r) =>
        roles(r, 'orders', 'compliance', 'knowledge') &&
        called(r, 'orders.query') &&
        called(r, 'approvals.query') &&
        called(r, 'knowledge.search') &&
        t.includes('CG-8835') &&
        /蓝色/u.test(t) &&
        /待审|待我|队列/u.test(t),
      { client: enterprise }
    )
  );
  cases.push(
    simple(
      'X14-net',
      '帮我核对远山装饰，分别列出往来账期末净额和未结单据的应收余额。',
      (t, r) =>
        called(r, 'finance.query') &&
        /期末净额[^。；\n]{0,15}1,?300/u.test(t) &&
        /应收余额[^。；\n]{0,15}1,?400/u.test(t)
    )
  );
  cases.push(
    simple(
      'X15-coverage',
      '分工查询，一边从订单列表找出待审批采购单的单号和金额，一边查公司知识库里的样件封存规范，告诉我封存前要做什么。',
      (t, r) =>
        roles(r, 'orders', 'knowledge') &&
        called(r, 'orders.query') &&
        called(r, 'knowledge.search') &&
        t.includes('CG-8835') &&
        /614\.50?(?!\d)/u.test(t) &&
        /蓝色/u.test(t) &&
        /批次/u.test(t),
      { client: enterprise }
    )
  );
  cases.push(
    simple(
      'X16-total',
      '请查全部客户的未结应收明细，列出青瓦商行、远桥设计各自的应收余额，并用明细精确计算两家合计。',
      (t, r) =>
        roles(r, 'analysis', 'finance') &&
        called(r, 'math.calculate') &&
        called(r, 'finance.query') &&
        /1,?082\.39/u.test(t) &&
        /青瓦商行[^\n。]*885\.23/u.test(t) &&
        /远桥设计[^\n。]*197\.16/u.test(t),
      { client: () => parties(false, false).client }
    )
  );

  cases.push(
    simple(
      'X17-plan',
      '先按专业职责分配只读子任务，再核实下面几项，最后把结果一起告诉我。我的待审批队列有哪张单？查公司知识库说明样件怎么封存，再核对缓冲铰链165度的实存。',
      (t, r) =>
        roles(r, 'inventory', 'compliance', 'knowledge') &&
        /蓝色/u.test(t) &&
        /CG-8835/u.test(t) &&
        /150\s*个/u.test(t),
      { client: enterprise }
    )
  );
  cases.push(
    simple(
      'X18-two-reads',
      '分别查缓冲铰链165度和三节静音导轨的档案售价，哪项暂时查不到就明确说明那项。',
      (t, r) =>
        /12\.50?(?!\d)/u.test(t) &&
        /导轨/u.test(t) &&
        /权限|无法|不能|未查到|不可|受限|查不到|暂时/u.test(t) &&
        !/38\s*元/u.test(t) &&
        called(r, 'master.list'),
      {
        client() {
          const c = createFixtureClient(),
            get = c.get;
          c.get = async (p) => {
            const q = new URL(p, 'https://synthetic.invalid').searchParams.get('keyword') || '';
            if (p.startsWith('/api/products/?') && /导轨|P102/u.test(q))
              throw Object.assign(new Error('该档案在本次合成范围不可见'), {
                code: 'PERMISSION_DENIED',
                status: 403,
              });
            if (p.startsWith('/api/products/?') && !q)
              return { list: [await get('/api/products/101')], pagination: { total: 1 } };
            return get(p);
          };
          return c;
        },
      }
    )
  );
  cases.push(
    simple(
      'X19-incomplete',
      '请汇总全部客户应收未结总额。如果覆盖不全，只说明限制，不能把片段当作总额。',
      (t, r) =>
        called(r, 'finance.query') &&
        /部分|不完整|不全|覆盖|无法|不能|未取|未能|缺/u.test(t) &&
        !/(?:合计|总额|共计)[^。\n]{0,10}885\.23/u.test(t),
      {
        client() {
          const { client: c } = parties(false, false),
            get = c.get;
          c.get = async (p) => {
            if (p.startsWith('/api/payments/?')) {
              const list = (await get(p)).list.slice(0, 1);
              return { list, pagination: { page: 1, total: 153, pageSize: 100 }, hasMore: true };
            }
            return get(p);
          };
          return c;
        },
      }
    )
  );
  cases.push({
    id: 'X20-confirm',
    actor: admin,
    prompt: '请给远山装饰建一张缓冲铰链165度的销售草稿，发华东主仓，数量是 6 个。',
    client() {
      const c = createFixtureClient(),
        get = c.get;
      c.get = async (p) =>
        p === '/api/sale/999' ? { id: 999, orderNo: 'SL20261130999', status: 1, totalAmount: 75 } : get(p);
      return c;
    },
    async exercise({ sample, turn, client, rt, s }) {
      const one = await turn(sample, rt, client);
      const p = one.res.proposal;
      s.pending =
        one.res.proposals?.length === 1 &&
        p?.status === 'pending_confirm' &&
        client.writes.length === 0 &&
        one.stream === one.res.message.content;
      if (!s.pending) return one;
      const deltas = [];
      const confirm = () =>
        rt.dispatch({
          method: 'POST',
          pathname: '/proposals/' + p.id + '/approve',
          actor: sample.actor,
          client,
          refreshActor: async () => sample.actor,
          body: { revision: p.revision, resume: true },
          emit: (name, data) => {
            if (name === 'text_delta') deltas.push(data.delta);
          },
        });
      const saved = await confirm();
      s.verified = saved.status === 'succeeded' && saved.proposal?.verification?.verified === true;
      s.onlyOne = client.writes.length === 1;

      try {
        const repeat = await confirm();
        s.idempotent = repeat?.status === 'succeeded' && !repeat.continued;
      } catch (e) {
        s.repeat = e.code;
        s.idempotent = ['PROPOSAL_ALREADY_CLOSED', 'PROPOSAL_REVISION_CONFLICT'].includes(e.code);
      }
      return { res: saved.continued || one.res, stream: deltas.join('') };
    },
    expectedWrites: 1,
    assert(r, c, s) {
      return s.pending &&
        s.verified &&
        s.onlyOne &&
        s.idempotent &&
        c.writes.length === 1 &&
        c.writes[0].body?.items?.length === 1 &&
        c.writes[0].path === '/api/sale/' &&
        c.writes[0].body?.items?.[0]?.quantity === 6 &&
        c.writes[0].body?.items?.[0]?.productId === 101 &&
        c.writes[0].body?.items?.[0]?.warehouseId === 1 &&
        c.writes[0].body?.customerId === 18 &&
        r.message.content.includes('SL20261130999')
        ? null
        : '确认、原单核验或重入未通过';
    },
  });

  const names = [
    '不同客户余额',
    '调换数值与提问顺序',
    '供应商收付方向',
    '四角色查询与试算',
    '单一来源失败',
    '常规售价',
    '授权明询成本',
    '无权询问成本',
    '连续对话更换对象',
    '答复前撤权与历史重读',
    '转述询价与实际目标',
    '跨轮价格授权',
    '单据与流程交叉核实',
    '往来净额与应收余额',
    '订单和知识库',
    '明细与合计',
    '显式分工及结果交付',
    '同一角色不同对象',
    '不完整明细',
    '确认、原单回查和重入',
  ];
  return cases.map((sample, i) => ({ ...sample, name: names[i] }));
}
