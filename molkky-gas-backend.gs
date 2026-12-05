/**
 * モルック仲間さがし - Google Apps Script バックエンド (v1.0)
 *
 * 【セットアップ手順】
 * 1. Googleドライブで新規スプレッドシートを作成（名前は何でもOK）
 * 2. メニューバー「拡張機能 → Apps Script」を開く
 * 3. このファイルの中身を全部コピペして保存（Ctrl+S）
 * 4. 右上「デプロイ → 新しいデプロイ」
 *    - 種類: ウェブアプリ
 *    - 次のユーザーとして実行: 自分
 *    - アクセスできるユーザー: 全員
 * 5. 「デプロイ」→ 権限を承認 → 表示された「ウェブアプリのURL」をコピー
 * 6. molkky.html の「設定」に貼って保存
 *    （仲間に配るときは、URLの後ろに ?api=<ウェブアプリのURL> を付けて共有すると、
 *      開いた人も自動で同じ掲示板につながります）
 *
 * 【コードを更新したとき】
 * 「デプロイ → デプロイを管理 → 鉛筆 → バージョン:新バージョン → デプロイ」（URLは変わりません）
 *
 * 【しくみ】
 *  - events シート：募集（日時・場所・定員・レベルなど）
 *  - members シート：参加表明
 *  - 募集の取り消し・参加の取り消しは、作成時に発行した「鍵」を持つ端末だけができます。
 *    鍵はシートに保存しますが、一覧などのレスポンスには含めません。
 */

const SHEET_EVENTS = 'events';
const SHEET_MEMBERS = 'members';
const EVENT_HEADERS = ['id', 'title', 'date', 'start', 'end', 'place', 'area', 'capacity',
  'level', 'gear', 'fee', 'note', 'host', 'contact', 'status', 'hostKey', 'createdAt'];
const MEMBER_HEADERS = ['eventId', 'memberId', 'name', 'comment', 'key', 'joinedAt'];

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    const body = JSON.parse(e.postData.contents);
    let result;
    switch (body.action) {
      case 'listEvents':  result = listEvents(body); break;
      case 'getEvent':    result = { event: getEvent(body.id) }; break;
      case 'createEvent': result = createEvent(body); break;
      case 'cancelEvent': result = cancelEvent(body); break;
      case 'joinEvent':   result = joinEvent(body); break;
      case 'leaveEvent':  result = leaveEvent(body); break;
      default: throw new Error('unknown action: ' + body.action);
    }
    return jsonResponse(result);
  } catch (err) {
    return jsonResponse({ error: err.message });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function doGet() {
  return jsonResponse({ ok: true, app: 'molkky', message: 'モルック仲間さがしAPI稼働中', version: '1.0' });
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getSheet(name, headers) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    sh.setFrozenRows(1);
    // 日付や時刻が自動変換されないよう文字列扱いにする
    sh.getRange('A:Z').setNumberFormat('@');
  }
  return sh;
}

function rows(sh, headers) {
  const values = sh.getDataRange().getValues();
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const o = { _row: i + 1 };
    headers.forEach((h, j) => { o[h] = values[i][j] === undefined ? '' : String(values[i][j]); });
    out.push(o);
  }
  return out;
}

function str(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max || 200);
}

function publicEvent(ev, members) {
  return {
    id: ev.id, title: ev.title, date: ev.date, start: ev.start, end: ev.end,
    place: ev.place, area: ev.area, capacity: Number(ev.capacity) || 0,
    level: ev.level, gear: ev.gear === 'true', fee: ev.fee, note: ev.note,
    host: ev.host, contact: ev.contact, status: ev.status, createdAt: ev.createdAt,
    members: members.filter(m => m.eventId === ev.id).map(m => ({
      id: m.memberId, name: m.name, comment: m.comment, joinedAt: m.joinedAt
    }))
  };
}

function todayStr() {
  return Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
}

function listEvents(body) {
  const evs = rows(getSheet(SHEET_EVENTS, EVENT_HEADERS), EVENT_HEADERS);
  const members = rows(getSheet(SHEET_MEMBERS, MEMBER_HEADERS), MEMBER_HEADERS);
  const from = body.includePast ? '0000-00-00' : todayStr();
  const events = evs
    .filter(ev => ev.date >= from)
    .map(ev => publicEvent(ev, members))
    .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
  return { events };
}

function findEvent(id) {
  const evs = rows(getSheet(SHEET_EVENTS, EVENT_HEADERS), EVENT_HEADERS);
  const ev = evs.find(e => e.id === id);
  if (!ev) throw new Error('募集が見つかりません');
  return ev;
}

function getEvent(id) {
  const ev = findEvent(id);
  const members = rows(getSheet(SHEET_MEMBERS, MEMBER_HEADERS), MEMBER_HEADERS);
  return publicEvent(ev, members);
}

function createEvent(body) {
  const e = body.event || {};
  if (!str(e.title)) throw new Error('タイトルを入れてください');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str(e.date))) throw new Error('日付が正しくありません');
  if (!str(e.place)) throw new Error('場所を入れてください');
  if (!str(e.host)) throw new Error('主催者の名前を入れてください');
  const id = Utilities.getUuid().replace(/-/g, '').slice(0, 10);
  const hostKey = Utilities.getUuid();
  const row = {
    id, title: str(e.title, 60), date: str(e.date, 10), start: str(e.start, 5), end: str(e.end, 5),
    place: str(e.place, 100), area: str(e.area, 30),
    capacity: String(Math.max(0, Math.min(99, parseInt(e.capacity, 10) || 0))),
    level: str(e.level, 20), gear: e.gear ? 'true' : 'false', fee: str(e.fee, 40),
    note: str(e.note, 500), host: str(e.host, 30), contact: str(e.contact, 200),
    status: 'open', hostKey, createdAt: new Date().toISOString()
  };
  getSheet(SHEET_EVENTS, EVENT_HEADERS).appendRow(EVENT_HEADERS.map(h => row[h]));
  return { id, hostKey, event: getEvent(id) };
}

function cancelEvent(body) {
  const ev = findEvent(body.id);
  if (!body.hostKey || body.hostKey !== ev.hostKey) throw new Error('この募集を取り消す権限がありません');
  const sh = getSheet(SHEET_EVENTS, EVENT_HEADERS);
  sh.getRange(ev._row, EVENT_HEADERS.indexOf('status') + 1).setValue('cancelled');
  return { event: getEvent(body.id) };
}

function joinEvent(body) {
  const ev = findEvent(body.id);
  if (ev.status !== 'open') throw new Error('この募集は中止になりました');
  if (ev.date < todayStr()) throw new Error('この募集は終了しました');
  const name = str(body.name, 30);
  if (!name) throw new Error('名前を入れてください');
  const sh = getSheet(SHEET_MEMBERS, MEMBER_HEADERS);
  const members = rows(sh, MEMBER_HEADERS).filter(m => m.eventId === ev.id);
  const cap = Number(ev.capacity) || 0;
  if (cap > 0 && members.length >= cap) throw new Error('満員になりました');
  if (members.some(m => m.name === name)) throw new Error('同じ名前の人がすでに参加しています');
  const memberId = Utilities.getUuid().replace(/-/g, '').slice(0, 10);
  const key = Utilities.getUuid();
  sh.appendRow([ev.id, memberId, name, str(body.comment, 100), key, new Date().toISOString()]);
  return { memberId, key, event: getEvent(ev.id) };
}

function leaveEvent(body) {
  const sh = getSheet(SHEET_MEMBERS, MEMBER_HEADERS);
  const m = rows(sh, MEMBER_HEADERS).find(r => r.eventId === body.id && r.memberId === body.memberId);
  if (!m) throw new Error('参加記録が見つかりません');
  if (!body.key || body.key !== m.key) throw new Error('この参加を取り消す権限がありません');
  sh.deleteRow(m._row);
  return { event: getEvent(body.id) };
}
