// 倩倩（鈞鋒公司）11/27 訂單本地重演：2026-11-23 實戰事故
// 客人原訊息（LINE 截圖逐字）：
//   訂購日期：11/27（五）11:00／聯絡人：鈞鋒公司／電話：062912171
//   外送地址：外送台南市南區新愛路38號之1
//   嫩煎司目魚柳餐盒1盒（半飯）／和風壽喜牛肉丼2盒／作弊日特餐一號4盒（加飯）
// 實戰結果（錯）：艾琳回 魚柳無價錢「金額待店裡確認」、壽喜牛丼被掛上（半飯）、
//   總計 $940（300＋640，漏了魚柳 135）；老闆親自回客人正確總計 $1,075。
// 正確結果應為：魚柳 $135、壽喜牛丼 $300（無半飯）、一號 $640（加飯），總計 $1,075。
// 用法：node test-qianqian-20261123.js
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'dummy';
process.env.BOSS_USER_ID = 'U_boss_test';

const path = require('path');

let forceParseFailed = false;

function qianqianOrder() {
  return {
    items: [
      { name: '嫩煎虱目魚柳', qty: 1, note: '半飯' },
      { name: '和風壽喜牛丼', qty: 2, note: null },
      { name: '作弊日一號', qty: 4, note: '加飯' },
    ],
    pickup_time: '11/27（五）11:00',
    name: '鈞鋒公司',
    phone: '062912171',
    address: '台南市南區新愛路38號之1',
  };
}

// ---- 假 LLM：依最後一則客人訊息回罐頭 JSON（模擬實戰時 LLM 的抽取結果）----
function fakeChat(history) {
  if (forceParseFailed) return Promise.resolve({ parseFailed: true });
  const last = (history[history.length - 1] || {}).content || '';
  if (last.includes('鈞鋒公司')) {
    return Promise.resolve({ reply: '好的', need_human: false, order: qianqianOrder(), customer_note: null });
  }
  if (last.includes('正常飯')) {
    return Promise.resolve({ reply: '好的', need_human: false, order: { items: [{ name: '和風壽喜牛丼', qty: 2, note: null }] }, customer_note: null });
  }
  if (last.includes('改成3盒')) {
    return Promise.resolve({ reply: '好的', need_human: false, order: { items: [{ name: '作弊日一號', qty: 3, note: '加飯' }] }, customer_note: null });
  }
  return Promise.resolve({ reply: '好的', need_human: false, order: null, customer_note: null });
}

// ---- 假客人檔案：記憶體版 ----
const sessions = new Map();
const fakeDb = {
  getSession: async (uid) => {
    if (!sessions.has(uid)) sessions.set(uid, { history: [], order: null });
    return sessions.get(uid);
  },
  saveSession: async () => {},
  getProfile: async () => ({ name: null, orderCount: '0' }),
  saveOrder: async (o) => { fakeDb._orders.push(o); },
  updateNote: async () => {},
  _orders: [],
};

// ---- 攔截 require：llm 與 customer-db 換成假的 ----
const llmPath = path.resolve(__dirname, 'lib/llm.js');
const dbPath = path.resolve(__dirname, 'lib/customer-db.js');
require.cache[llmPath] = { exports: { chat: fakeChat } };
require.cache[dbPath] = { exports: fakeDb };

// ---- 攔截 fetch：LINE reply/push 只記錄不送出 ----
const replies = [];
global.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  if (url.includes('/message/reply')) replies.push({ to: 'reply', texts: body.messages.map((m) => m.text) });
  if (url.includes('/message/push')) replies.push({ to: body.to, texts: body.messages.map((m) => m.text) });
  return { ok: true, text: async () => '' };
};

const { handleMessage } = require('./lib/handler');

const QIANQIAN_MSG = [
  '訂購日期：11/27（五）11:00',
  '聯絡人：鈞鋒公司',
  '電話：062912171',
  '外送地址：外送台南市南區新愛路38號之1',
  '',
  '餐盒名稱及數量：',
  '嫩煎司目魚柳餐盒1盒（半飯）',
  '和風壽喜牛肉丼2盒',
  '作弊日特餐一號4盒（加飯）',
].join('\n');

async function send(uid, text) {
  const before = replies.length;
  await handleMessage({ source: { userId: uid }, message: { text }, replyToken: `tok-${Date.now()}-${Math.random()}` });
  return replies.slice(before).map((r) => r.texts.join('\n'));
}
const pushesToBoss = () => replies.filter((r) => r.to === 'U_boss_test').map((r) => r.texts.join('\n'));

(async () => {
  let pass = 0, fail = 0;
  const check = (name, cond, detail) => {
    if (cond) { pass++; console.log(`PASS ${name}`); }
    else { fail++; console.log(`FAIL ${name}:: ${detail}`); }
  };

  // 1. LLM 路徑：完整訂單直接成立，總額正確 $1,075
  let r = await send('U_qq1', QIANQIAN_MSG);
  let joined = r.join('\n');
  check('倩倩 魚柳有價錢135', joined.includes('嫩煎虱目魚柳 x1（半飯） $135'), joined);
  check('倩倩 壽喜牛丼沒有半飯', joined.includes('和風壽喜牛丼 x2 $300') && !joined.includes('和風壽喜牛丼 x2（半飯）'), joined);
  check('倩倩 一號加飯640', joined.includes('作弊日一號 x4（加飯） $640'), joined);
  check('倩倩 總計1075', joined.includes('總計 $1075 元'), joined);
  check('倩倩 沒有金額待確認', !joined.includes('金額待'), joined);
  check('倩倩 沒有整筆半飯備註', !joined.includes('備註：半飯'), joined);
  check('倩倩 老闆推播總計1075', pushesToBoss().some((t) => t.includes('總計 $1075 元')), JSON.stringify(pushesToBoss()));
  check('倩倩 訂單寫入1筆', fakeDb._orders.length === 1, JSON.stringify(fakeDb._orders.length));

  // 2. 成立後客人更正「壽喜牛肉丼2盒（正常飯）」→ 修正後的第一版收據本來就是對的，
  // 這句等於沒改東西，艾琳只回「好的」，不重推老闆、不重寫檔，訂單維持正確
  const pushesBeforeFix = pushesToBoss().length;
  r = await send('U_qq1', '和風壽喜牛肉丼2盒（正常飯）');
  joined = r.join('\n');
  check('更正 沒改東西只回好的', joined.trim() === '好的', joined);
  check('更正 不重推老闆', pushesToBoss().length === pushesBeforeFix, JSON.stringify(pushesToBoss().length));
  check('更正 不重複寫檔', fakeDb._orders.length === 1, JSON.stringify(fakeDb._orders.length));
  const ord1 = sessions.get('U_qq1').order;
  check('更正 訂單維持正確', ord1 && ord1.items.find((i) => i.name === '和風壽喜牛丼' && !i.note)
    && ord1.items.find((i) => i.name === '嫩煎虱目魚柳' && i.note === '半飯'), JSON.stringify(ord1));

  // 2b. 真正改數量「一號改成3盒」→ 更新收據、總額重算 135＋300＋480＝915，只推播不重寫檔
  r = await send('U_qq1', '作弊日一號改成3盒');
  joined = r.join('\n');
  check('改數量 收據是更新版', joined.includes('訂單已更新'), joined);
  check('改數量 一號3盒480', joined.includes('作弊日一號 x3（加飯） $480'), joined);
  check('改數量 總計915', joined.includes('總計 $915 元'), joined);
  check('改數量 老闆收到訂單修改', pushesToBoss().slice(-1)[0].includes('【訂單修改】'), JSON.stringify(pushesToBoss().slice(-1)));
  check('改數量 不重複寫檔', fakeDb._orders.length === 1, JSON.stringify(fakeDb._orders.length));

  // 3. 救援路徑（LLM 解析失敗）：同一則訊息只靠正規表示式也要抓全三品、算對總額
  forceParseFailed = true;
  r = await send('U_qq2', QIANQIAN_MSG);
  joined = r.join('\n');
  check('救援路徑 直接成立', joined.includes('已幫您登記訂單'), joined);
  check('救援路徑 魚柳有價錢135', joined.includes('嫩煎台南虱目魚柳 x1（半飯） $135'), joined);
  check('救援路徑 壽喜牛丼沒有半飯', joined.includes('和風壽喜牛丼 x2 $300') && !joined.includes('和風壽喜牛丼 x2（半飯）'), joined);
  check('救援路徑 總計1075', joined.includes('總計 $1075 元'), joined);
  check('救援路徑 沒有金額待確認', !joined.includes('金額待'), joined);
  check('救援路徑 沒有整筆半飯備註', !joined.includes('備註：半飯'), joined);
  forceParseFailed = false;

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
