// 邱小姐（南二中教務處）11/26 外送單本地重演：2026-11-24 實戰事故
// 客人原訊息（LINE 截圖逐字）：
// 你好，11/26(四)中午要訂餐外送喔，謝謝。
// 1.外送日期：11/26(星期四)／2.聯絡人：教務處邱小姐／3.送達時間：上午11:30前
// 4.聯絡電話：0982368306或2514526分機304／5.外送地址：台南二中弘道樓 2F 教務處
// 6.餐點內容：
// ✅厚切舒肥嫩雞胸(紅蔥醬)(半飯) 1個。135元
// ✅泰式低脂打拋豬肉(半飯) 1個。135元
// ✅嫩煎虱目魚柳 2個。270元
// ✅綠野鮮蔬盒 1個。110元
// ✅韓式醬烤梅花豬餐盒(半飯) 1個。135元
// ✅韓式醬烤梅花豬餐盒 2個。270元
// ➡️共 8 個餐盒，1055元。
// (不要餐具、不用收據)
//
// 實戰結果（錯）：艾琳回 6 個／$785（魚柳 x1、梅花豬 x1(半飯)＋x1），客人自己抓出應為 8 個／$1,055；
// 之後客人補一句「後天星期四中午的外送喔」，艾琳又發「訂單已更新」，取餐時間變成「後天」；
// 另「不用收據」與停車指示沒進訂單。
// 正確結果應為：雞胸 x1(半飯)135、打拋豬 x1(半飯)135、魚柳 x2 270、綠野 x1 110、
// 梅花豬 x1(半飯)135＋x2 270，共 8 個，總計 $1,055；取餐時間 11/26 11:30；
// 備註含不要餐具、不用收據、停車指示。
// 用法：node test-qiu-nanschool-20261124.js
process.env.LINE_CHANNEL_ACCESS_TOKEN = 'dummy';
process.env.BOSS_USER_ID = 'U_boss_test';

const path = require('path');

let relWord = '後天'; // 後天覆蓋測試用，由測試設定為「後天」或「大後天」

// ---- 假 LLM：依最後一則客人訊息回罐頭 JSON（模擬實戰時 LLM 的抽取結果，含實戰的錯誤）----
function fakeChat(history) {
const last = (history[history.length - 1] || {}).content || '';
if (last.includes('邱小姐')) {
// 實戰時 LLM 的抽取結果（錯）：魚柳 2 個讀成 1 個、梅花豬 2 個讀成 1 個，
// 總數自己算成 6 個／785 元（客人明明寫了共 8 個／1055元）；備註只抓到不要餐具
return Promise.resolve({
reply: '好的', need_human: false,
order: {
items: [
{ name: '厚切舒肥嫩雞胸', qty: 1, note: '半飯'},
{ name: '泰式打拋豬', qty: 1, note: '半飯'},
{ name: '嫩煎台南虱目魚柳', qty: 1, note: null},
{ name: '綠野鮮蔬盒', qty: 1, note: null},
{ name: '韓式醬烤梅花豬', qty: 1, note: '半飯'},
{ name: '韓式醬烤梅花豬', qty: 1, note: null},
],
pickup_time: '11/26 11:30',
name: '邱小姐',
phone: '0982368306',
address: '台南二中弘道樓 2F 教務處',
generalNote: '不要餐具',
customer_total: 785,
customer_count: 6,
},
customer_note: null,
});
}
if (last.includes('王小明')) {
// 硬停測試：魚柳 2 個寫 200 元（2×135＝270，對不上），總額也對不上
return Promise.resolve({
reply: '好的', need_human: false,
order: {
items: [
{ name: '嫩煎台南虱目魚柳', qty: 2, note: null},
{ name: '厚切舒肥嫩雞胸', qty: 1, note: null},
],
pickup_time: '11/27 11:00',
name: '王小明',
phone: '0912345678',
address: '台南市南區永華路一段255號',
generalNote: null,
customer_total: 335,
customer_count: 3,
},
customer_note: null,
});
}
if (last.includes('陳小姐')) {
// 王先生式回歸：客人自算總額錯（300 元），但逐行金額都對（270＋135＝405），照正確的登記＋提醒
return Promise.resolve({
reply: '好的', need_human: false,
order: {
items: [
{ name: '厚切舒肥嫩雞胸', qty: 2, note: null},
{ name: '嫩煎台南虱目魚柳', qty: 1, note: null},
],
pickup_time: '11/27 11:00',
name: '陳小姐',
phone: '0912345679',
address: '台南市中西區民生路一段100號',
generalNote: null,
customer_total: 300,
customer_count: 3,
},
customer_note: null,
});
}
if (last.includes('後天') || last.includes('大後天')) {
return Promise.resolve({
reply: '好的', need_human: false,
order: { pickup_time: relWord},
customer_note: null,
});
}
return Promise.resolve({ reply: '好的', need_human: false, order: null, customer_note: null});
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
const replies = [];
global.fetch = async (url, opts) => {
const body = JSON.parse(opts.body);
if (url.includes('/message/reply')) replies.push({ to: 'reply', texts: body.messages.map((m) => m.text)});
if (url.includes('/message/push')) replies.push({ to: body.to, texts: body.messages.map((m) => m.text)});
return { ok: true, text: async () => ''};
};

const { handleMessage, salvage, extractLineOrders, reconcileItemsWithText} = require('./lib/handler');
const { HOLIDAYS, taiwanToday, parsePickupDate} = require('./lib/holidays');

const QIU_MSG = [
'你好，11/26(四)中午要訂餐外送喔，謝謝。',
'',
'1.外送日期：11/26(星期四)',
'2.聯絡人：教務處邱小姐',
'3.送達時間：上午11:30前',
'4.聯絡電話：0982368306或2514526分機304',
'5.外送地址：台南二中弘道樓 2F 教務處',
'6.餐點內容：',
'',
'✅厚切舒肥嫩雞胸(紅蔥醬)(半飯) 1個。135元',
'✅泰式低脂打拋豬肉(半飯) 1個。135元',
'✅嫩煎虱目魚柳 2個。270元',
'✅綠野鮮蔬盒 1個。110元',
'✅韓式醬烤梅花豬餐盒(半飯) 1個。135元',
'✅韓式醬烤梅花豬餐盒 2個。270元',
'',
'➡️共 8 個餐盒，1055元。',
'(不要餐具、不用收據)',
'【車子可以停在弘道樓前，進校門時向傳達室說明要外送到教務處即可】',
'',
].join('\n');

const HARDSTOP_MSG = [
'訂購日期：11/27（五）11:00',
'聯絡人：王小明',
'電話：0912345678',
'外送地址：台南市南區永華路一段255號',
'嫩煎虱目魚柳 2個。200元',
'厚切舒肥嫩雞胸 1個。135元',
'共 3 個 335元',
].join('\n');

const WANGSTYLE_MSG = [
'厚切舒肥嫩雞胸 2個。270元',
'嫩煎虱目魚柳 1個。135元',
'共 3 個 300元',
'聯絡人：陳小姐',
'電話：0912345679',
'外送地址：台南市中西區民生路一段100號',
'外送日期：11/27（五）11:00',
].join('\n');

async function send(uid, text) {
const before = replies.length;
await handleMessage({ source: { userId: uid}, message: { text}, replyToken: `tok-${Date.now()}-${Math.random()}`});
return replies.slice(before).map((r) => r.texts.join('\n'));
}
const pushesToBoss = () => replies.filter((r) => r.to === 'U_boss_test').map((r) => r.texts.join('\n'));

// 之後幾天內不是週日、不是國定假日的日期（後天覆蓋測試用，取餐日必須是未來日）
function pickFutureDate() {
const today = taiwanToday();
const [y, m, d] = today.split('-').map(Number);
for (const k of [2, 3]) {
const t = new Date(y, m - 1, d + k);
const ds = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
if (t.getDay() === 0 || HOLIDAYS[ds]) continue;
return { k, ds, md: `${t.getMonth() + 1}/${t.getDate()}`};
}
return null;
}

(async () => {
let pass = 0, fail = 0;
const check = (name, cond, detail) => {
if (cond) { pass++; console.log(`PASS ${name}`);}
else { fail++; console.log(`FAIL ${name}:: ${detail}`);}
};

// 0. 逐行解析：六行各別抓到正確品項／數量／小計／備註（兩行梅花豬分開，半飯與原味不混）
const lines = extractLineOrders(QIU_MSG);
check('逐行解析 6 行', lines.length === 6, JSON.stringify(lines.map((l) => l.line)));
const porkLines = lines.filter((l) => l.items.some((i) => i.name === '韓式醬烤梅花豬'));
check('逐行解析 梅花豬兩行分開', porkLines.length === 2
&& porkLines[0].items[0].qty === 1 && porkLines[0].items[0].note === '半飯'
&& porkLines[1].items[0].qty === 2 && porkLines[1].items[0].note === null,
JSON.stringify(porkLines));
check('逐行解析 魚柳 2 個 270 元', lines.some((l) => l.items.some((i) => i.name === '嫩煎台南虱目魚柳' && i.qty === 2) && l.amount === 270),
JSON.stringify(lines));

// 0b. 總額正則：三種寫法都要抓到；「共 8 個人」是指人數，不認
check('總額正則 共5個690元', (() => { const s = salvage('共5個690元'); return s.customer_count === 5 && s.customer_total === 690;})(), '');
check('總額正則 共 8 個餐盒，1055元', (() => { const s = salvage('➡️共 8 個餐盒，1055元。'); return s.customer_count === 8 && s.customer_total === 1055;})(), '');
check('總額正則 共 8 個人不認', (() => { const s = salvage('我們共 8 個人，雞胸 2 盒'); return s.customer_count == null;})(), JSON.stringify(salvage('我們共 8 個人，雞胸 2 盒')));
check('總額正則 總計 1055 元', (() => { const s = salvage('總計 1055 元'); return s.customer_total === 1055;})(), '');

// 0c. 救援＋更正：救援自己算出 7 個（梅花豬併錯），經逐行核對要變成正確的 8 個
const salv = salvage(QIU_MSG);
check('救援 總數 8／1055', salv.customer_count === 8 && salv.customer_total === 1055, JSON.stringify({ c: salv.customer_count, t: salv.customer_total}));
check('救援 備註含不用收據＋停車指示', (salv.generalNote || '').includes('不用收據') && (salv.generalNote || '').includes('車子可以停在弘道樓前'),
JSON.stringify(salv.generalNote));
const fixed = reconcileItemsWithText(QIU_MSG, salv.items);
const fixedCount = fixed.items.reduce((a, i) => a + i.qty, 0);
check('救援＋更正 8 個不失敗',!fixed.failed && fixedCount === 8, JSON.stringify(fixed));
check('救援＋更正 梅花豬半飯1＋原味2', fixed.items.some((i) => i.name === '韓式醬烤梅花豬' && i.qty === 1 && i.note === '半飯')
&& fixed.items.some((i) => i.name === '韓式醬烤梅花豬' && i.qty === 2 &&!i.note), JSON.stringify(fixed.items));

// 0d. 雙拼回歸：括號裡的主菜不是另外的品項
const shuang = extractLineOrders('雙拼（雞腿排+梅花豬）$160\n嫩煎虱目魚柳 1個。135元');
check('雙拼 括號主菜不另計', shuang.length === 2 && shuang[0].items.length === 1 && shuang[0].items[0].name === '120%元氣雙拼'
&& shuang[1].items[0].name === '嫩煎台南虱目魚柳', JSON.stringify(shuang));
const shuangRec = reconcileItemsWithText('雙拼（雞腿排+梅花豬）$160\n嫩煎虱目魚柳 1個。135元',
[{ name: '120%元氣雙拼', qty: 1, note: null}, { name: '嫩煎台南虱目魚柳', qty: 1, note: null}]);
check('雙拼 金額對得上不失敗',!shuangRec.failed && shuangRec.allLinesValidated, JSON.stringify(shuangRec));

// 1. 實戰重演（LLM 數量誤判）：同一則訊息要更正成 8 個／$1,055 並登記成立
const ordersBefore = fakeDb._orders.length;
let r = await send('U_qiu1', QIU_MSG);
let joined = r.join('\n');
check('實戰重演 魚柳 x2 270', joined.includes('嫩煎台南虱目魚柳 x2 $270'), joined);
check('實戰重演 梅花豬半飯 x1 135', joined.includes('韓式醬烤梅花豬 x1（半飯） $135'), joined);
check('實戰重演 梅花豬原味 x2 270', joined.includes('韓式醬烤梅花豬 x2 $270'), joined);
check('實戰重演 共 8 個總計 1055', joined.includes('共 8 個，總計 $1055 元'), joined);
check('實戰重演 取餐時間 11/26 11:30', joined.includes('取餐時間：11/26 11:30'), joined);
check('實戰重演 備註三項都在', joined.includes('不用收據') && joined.includes('車子可以停在弘道樓前'), joined);
check('實戰重演 沒有小提醒（總數本來就對）',!joined.includes('小提醒'), joined);
check('實戰重演 老闆推播 1055', pushesToBoss().some((t) => t.includes('總計 $1055 元')), JSON.stringify(pushesToBoss()));
check('實戰重演 訂單寫入1筆', fakeDb._orders.length === ordersBefore + 1, JSON.stringify(fakeDb._orders.length));
const saved = fakeDb._orders[fakeDb._orders.length - 1];
const savedCount = (saved.items || []).reduce((a, i) => a + i.qty, 0);
check('實戰重演 寫檔是 8 個', savedCount === 8, JSON.stringify(saved.items));

// 2. 硬停：逐行金額對不上（魚柳 2 個寫 200 元，應為 270 元）→ 不登記、問客人、通知老闆
const ordersBefore2 = fakeDb._orders.length;
const bossBefore2 = pushesToBoss().length;
r = await send('U_qiu2', HARDSTOP_MSG);
joined = r.join('\n');
check('硬停 不登記', fakeDb._orders.length === ordersBefore2, JSON.stringify(fakeDb._orders.length));
check('硬停 回覆是確認不是收據', joined.includes('確認') &&!joined.includes('已幫您登記訂單'), joined);
check('硬停 指出 200 與 270 的差異', joined.includes('200') && joined.includes('270'), joined);
check('硬停 老闆收到待確認', pushesToBoss().length === bossBefore2 + 1 && pushesToBoss().slice(-1)[0].includes(''),
JSON.stringify(pushesToBoss().slice(-1)));

// 3. 王先生式回歸：客人自算總額錯（300 元），逐行金額都對 → 照正確的 405 元登記＋提醒
const ordersBefore3 = fakeDb._orders.length;
r = await send('U_qiu3', WANGSTYLE_MSG);
joined = r.join('\n');
check('王先生式 照 405 登記', joined.includes('總計 $405 元'), joined);
check('王先生式 有更正提醒', joined.includes('客人自算總額 300 元，依菜單正確應為 405 元'), joined);
check('王先生式 訂單寫入', fakeDb._orders.length === ordersBefore3 + 1, JSON.stringify(fakeDb._orders.length));

// 4. 後天覆蓋：已成立訂單的具體日期，不被相對說法覆蓋
const fut = pickFutureDate();
if (fut) {
relWord = fut.k === 2? '後天': '大後天';
const uid = 'U_qiu4';
const sess = await fakeDb.getSession(uid);
sess.order = {
items: [
{ name: '厚切舒肥嫩雞胸', qty: 1, note: '半飯'},
{ name: '嫩煎台南虱目魚柳', qty: 2, note: null},
],
status: 'confirmed',
pickup_time: `${fut.md} 11:30`,
name: '邱小姐',
phone: '0982368306',
address: '台南二中弘道樓 2F 教務處',
generalNote: '不要餐具',
};
r = await send(uid, `${relWord}中午的外送喔~段考日所以訂餐人數較少`);
joined = r.join('\n');
const ord = sessions.get(uid).order;
check('後天覆蓋 取餐時間維持具體日期', ord && ord.pickup_time === `${fut.md} 11:30`, JSON.stringify(ord && ord.pickup_time));
check('後天覆蓋 不重發更新收據',!joined.includes('訂單已更新') &&!joined.includes('取餐時間：後天'), joined);
} else {
console.log('SKIP 後天覆蓋：未來兩天皆為週日或國定假日');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail? 1: 0);
})();
