// 艾琳自取訂單本地測試：不連 LINE、不連試算表，測 handler.js 的自取標記＋狀態機
// 政策（2026-12-07 老闆指示，取代 2026-11-03 導向線上點餐的舊規則）：
// 客人說自取就是自取，LINE 直接登記自取預訂，不問外送地址；收據與老闆推播註明自取。
// 用法：node test-pickup-split.js
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'dummy';
process.env.BOSS_USER_ID = 'U_boss_test';

const path = require('path');
const Module = require('module');

// ---- 假 LLM：依最後一則使用者訊息抽取欄位（模擬真實 LLM 會做的事）----
const ITEM_MAP = [
['韓式醬烤梅花豬', '韓式醬烤梅花豬'], ['梅花豬', '韓式醬烤梅花豬'],
['厚切舒肥雞胸肉', '厚切舒肥嫩雞胸'], ['舒肥雞胸', '厚切舒肥嫩雞胸'],
['雞胸', '厚切舒肥嫩雞胸'],
['打拋豬', '泰式打拋豬'],
['虱目魚柳', '嫩煎台南虱目魚柳'], ['魚柳', '嫩煎台南虱目魚柳'],
];
function fakeChat(history) {
const lastUser = [...history].reverse().find((h) => h.role === 'user');
const text = lastUser? lastUser.content: '';
const order = { items: []};
for (const [kw, name] of ITEM_MAP) {
// 品名後接數量（例：「打拋豬 x5」「雞胸 x1」）或數量在前（例：「2個雞胸」），都認
const m = text.match(new RegExp(`${kw}[^0-9]{0,4}[xX×\\*]?\\s*(\\d+)\\s*[盒個份]?`))
  || text.match(new RegExp(`(\\d+)\\s*個?${kw}`))
  || (text.includes(kw)? [null, '1']: null);
if (m &&!order.items.find((i) => i.name === name)) order.items.push({ name, qty: parseInt(m[1], 10), note: null});
}
const phoneM = text.match(/09(?:[- ]?\d){8}/);
if (phoneM) order.phone = phoneM[0].replace(/\D/g, '');
const nameM = text.match(/我姓(\S)/) || text.match(/([王李張劉陳楊黃趙吳周徐孫馬朱胡郭何羅梁鄭謝宋唐鄧韓馮董蕭程曹袁許傅沈曾彭呂蘇盧蔣蔡賈丁魏薛葉閻余潘杜戴夏鍾汪田任姜范方石姚譚廖鄒熊金陸郝孔白崔康毛邱秦江史顧侯邵孟龍萬段雷錢湯尹黎易常武喬賀賴龔文])(小姐|先生)/);
if (nameM) order.name = nameM[1] + (nameM[2] || '小姐');
const addrM = text.match(/送到(.+)$/);
if (addrM) order.address = addrM[1].trim();
// 取餐時間：明確日期＋時刻（例：12/09 17:40）、相對日期、或「出發過去拿」等寫法
const dtM = text.match(/(\d{1,2})\/(\d{1,2})/);
const tmM = text.match(/(\d{1,2})[：:](\d{2})/);
if (dtM) order.pickup_time = dtM[0] + (tmM ? ' ' + tmM[0] : '');
else if (/出發過去拿|中午12點|明天中午/.test(text)) order.pickup_time = text;
else if (tmM) order.pickup_time = tmM[0];
else if (/明天|後天|今天|今日|週[一二三四五六日天]/.test(text)) order.pickup_time = text.match(/明天|後天|今天|今日|週[一二三四五六日天]/)[0];
if (!order.items.length) delete order.items;
const reply = order.items? '收到，記下了。': '您好，請問需要什麼呢？';
return Promise.resolve({ reply, order: Object.keys(order).length? order: null, need_human: false, parseFailed: false});
}

// ---- 假客人檔案：記憶體版 ----
const sessions = new Map();
const fakeDb = {
getSession: async (uid) => {
if (!sessions.has(uid)) sessions.set(uid, { history: [], order: null});
return sessions.get(uid);
},
saveSession: async () => {},
getProfile: async () => ({ name: null, orderCount: '0'}),
saveOrder: async (o) => { fakeDb._orders.push(o);},
updateNote: async () => {},
_orders: [],
};

// ---- 攔截 require：llm 與 customer-db 換成假的 ----
const llmPath = path.resolve(__dirname, 'lib/llm.js');
const dbPath = path.resolve(__dirname, 'lib/customer-db.js');
require.cache[llmPath] = { exports: { chat: fakeChat}};
require.cache[dbPath] = { exports: fakeDb};

// ---- 攔截 fetch：LINE reply/push 只記錄不送出 ----
const replies = []; // {to, texts}
global.fetch = async (url, opts) => {
const body = JSON.parse(opts.body);
if (url.includes('/message/reply')) replies.push({ to: 'reply', texts: body.messages.map((m) => m.text)});
if (url.includes('/message/push')) replies.push({ to: body.to, texts: body.messages.map((m) => m.text)});
return { ok: true, text: async () => ''};
};

const { handleMessage, salvage } = require('./lib/handler');

async function send(uid, text) {
const before = replies.length;
await handleMessage({ source: { userId: uid}, message: { text}, replyToken: `tok-${Date.now()}-${Math.random()}`});
return replies.slice(before).map((r) => r.texts.join('\n'));
}

(async () => {
let pass = 0, fail = 0;
const check = (name, cond, detail) => {
if (cond) { pass++; console.log(`PASS ${name}`);}
else { fail++; console.log(`FAIL ${name}:: ${detail}`);}
};

// 情境 0：根因 — 「順路過去拿就好」不能被當成地址（慧菁事故：salvage 因「順路」有「路」字整行當地址）
check('0 salvage 不把「順路過去拿」當地址', salvage('因為在成大這邊，我們順路過去拿就好').address === null,
  JSON.stringify(salvage('因為在成大這邊，我們順路過去拿就好')));
check('0b salvage 編號清單數量正確（2.打拋豬 x5 不是 x2）',
  JSON.stringify(salvage('1.厚切舒肥嫩雞胸 x1\n2.泰式低脂打拋豬 x5\n3.嫩煎虱目魚柳 x2').items) ===
  JSON.stringify([{ name: '厚切舒肥嫩雞胸', qty: 1 }, { name: '泰式打拋豬', qty: 5 }, { name: '嫩煎台南虱目魚柳', qty: 2 }]),
  JSON.stringify(salvage('1.厚切舒肥嫩雞胸 x1\n2.泰式低脂打拋豬 x5\n3.嫩煎虱目魚柳 x2').items));

// 情境 1：唐小姐自取重演 — 點餐後說「現在出發過去拿」，再給姓名電話、取餐時間 → 自取單直接成立
let r = await send('U_tang', '我要韓式醬烤梅花豬1個、厚切舒肥雞胸肉1個');
r = await send('U_tang', '現在出發過去拿');
check('1a 說自取後訂單保留、標記自取、不問地址', sessions.get('U_tang').order !== null
  && sessions.get('U_tang').order.delivery_type === 'pickup' && !r.join('').includes('外送地址'),
  r.join(' | ') + ' / ' + JSON.stringify(sessions.get('U_tang').order));
r = await send('U_tang', '我姓唐，唐小姐');
r = await send('U_tang', '手機09-2872-0980');
check('1b 自取單直接成立、收據寫自取、總額 270', r.join('').includes('已幫您登記訂單') && r.join('').includes('自取')
  && r.join('').includes('總計 $270') && !r.join('').includes('外送地址'), r.join(' | '));
check('1c 自取單有寫檔＋推播老闆', fakeDb._orders.length === 1
  && replies.some((x) => x.to === 'U_boss_test' && x.texts.join('').includes('自取')), String(fakeDb._orders.length));
r = await send('U_tang', '今天晚上六點拿');
check('1d 成立後補時間不重複成立', fakeDb._orders.length === 1
  && sessions.get('U_tang').order && sessions.get('U_tang').order.status === 'confirmed', r.join(' | '));

// 情境 2：外送預訂正常流程 — 有地址 → 摘要 → 確認 → 成立＋老闆推播
await send('U_chen', '我要2個雞胸，明天中午12點送到台南市南區永華路一段255號');
await send('U_chen', '我姓陳');
r = await send('U_chen', '0912345678');
check('2a 外送有地址會直接成立收據（2026-11-17 改：不再等確認）', r.join('').includes('已幫您登記訂單') && r.join('').includes('外送地址'), r.join(' | '));
r = await send('U_chen', '確認');
check('2b 外送已直接成立、確認不重複', fakeDb._orders.length === 2 && sessions.get('U_chen').order && sessions.get('U_chen').order.status === 'confirmed', r.join(' | '));
check('2c 老闆收到推播', replies.some((x) => x.to === 'U_boss_test' && x.texts.join('').includes('')), JSON.stringify(replies.filter((x) => x.to === 'U_boss_test').length));

// 情境 3：沒地址也沒自取關鍵字 — 不出摘要，改問「外送還是自取」；確認也不成立
await send('U_amb', '我要2個雞胸');
await send('U_amb', '明天中午');
await send('U_amb', '我姓林');
r = await send('U_amb', '0922333444');
check('3a 無地址不出摘要、改問外送還是自取',!r.join('').includes('跟你確認一下訂單') && r.join('').includes('外送還是自取'), r.join(' | '));
r = await send('U_amb', '確認');
check('3b 無地址確認也不成立',!r.join('').includes('訂單成立'), r.join(' | '));
check('3c 訂單總數仍只有前面 2 筆', fakeDb._orders.length === 2, String(fakeDb._orders.length));

// 情境 4：第一則就說自取＋品項 — 直接建自取單、不問地址
r = await send('U_first', '我要自取，2個雞胸');
check('4 自取首則即建單、不問地址', sessions.get('U_first').order !== null
  && sessions.get('U_first').order.delivery_type === 'pickup' && !r.join('').includes('外送地址'),
  r.join(' | ') + ' / ' + JSON.stringify(sessions.get('U_first').order));

// 情境 5：慧菁事故重演（2026-12-07 實戰）— 取餐時間＋取餐人就是自取，補一句「順路過去拿」也不問地址
r = await send('U_huijing', '你好，想要預訂餐盒 12/09(三) 取餐時間17:40 1.厚切舒肥嫩雞胸 x1 2.泰式低脂打拋豬 x5 3.嫩煎虱目魚柳 x2 總共8個 打統編：69115908 取餐人：李小姐');
check('5a 首則取餐語言即認自取、只問電話不問地址', r.join('').includes('電話') && !r.join('').includes('外送地址')
  && sessions.get('U_huijing').order && sessions.get('U_huijing').order.delivery_type === 'pickup', r.join(' | '));
r = await send('U_huijing', '因為在成大這邊，我們順路過去拿就好');
check('5b 補「順路過去拿」不重問地址、訂單還在（8 個）', !r.join('').includes('外送地址')
  && sessions.get('U_huijing').order && sessions.get('U_huijing').order.items.length === 3, r.join(' | '));
r = await send('U_huijing', '0987654321');
check('5c 補電話後自取單成立、收據 8 個 1080 元、寫自取', r.join('').includes('已幫您登記訂單')
  && r.join('').includes('共 8 個，總計 $1080 元') && r.join('').includes('自取') && !r.join('').includes('外送地址'), r.join(' | '));
check('5d 慧菁單有寫檔', fakeDb._orders.length === 3, String(fakeDb._orders.length));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail? 1: 0);
})();
