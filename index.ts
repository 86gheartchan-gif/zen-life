// 禪修生活｜後台（Supabase Edge Function）
// 規則與原本的 Apps Script 版本相同，資料改存在資料庫的 app_rows 表（sheet＝原本的工作表名稱，data＝一列資料）。
// 機密（LINE 推播 Token）放在「Edge Functions → Secrets」的 LINE_MSG_TOKEN，不寫在程式裡。

// deno-lint-ignore-file no-explicit-any
const LINE_LOGIN_CHANNEL_ID = '2013325493';                       // LINE 登入頻道的 Channel ID（不是機密）
const APP_LINK = 'https://liff.line.me/2013325493-7zfSjnAo';      // 推播訊息會附上
const AWAY_DAYS = 14;                                             // 幾天沒上課就提醒

const CLASS_DEF = [
  { id: '印心佛法根本大法-基礎班-週一晚上', type: '印心佛法根本大法-基礎班', day: '週一', part: '晚上', time: '7:30', dow: 1 },
  { id: '印心佛法根本大法-基礎班-週四下午', type: '印心佛法根本大法-基礎班', day: '週四', part: '下午', time: '1:30', dow: 4 },
  { id: '印心佛法根本大法-基礎班-週日早上', type: '印心佛法根本大法-基礎班', day: '週日', part: '早上', time: '11:00', dow: 7 },
  { id: '佛傳心印見性禪-週二晚上', type: '佛傳心印見性禪', day: '週二', part: '晚上', time: '7:30', dow: 2 },
  { id: '佛傳心印見性禪-週日早上', type: '佛傳心印見性禪', day: '週日', part: '早上', time: '9:00', dow: 7 },
  { id: '印心佛法根本大法-高級班-週三晚上', type: '印心佛法根本大法-高級班', day: '週三', part: '晚上', time: '7:30', dow: 3 }
];
const CLASS_LIST = CLASS_DEF.map(c => c.id);
const OLD_CLASS: Record<string, string> = { '基礎班-': '印心佛法根本大法-基礎班-', '精進班-': '佛傳心印見性禪-', '進階班-': '印心佛法根本大法-高級班-' };
const R = { NEW: '師兄姐', LEADER: '組長', VOL: '義工', OWNER: '會館負責人', ADMIN: '行政助理' };
const ALL_ROLES = [R.NEW, R.LEADER, R.VOL, R.OWNER, R.ADMIN];
const SHARE_ROLES = ['組長', '會館負責人', '行政助理'];
const THREAD_ROLES = ['組長', '義工', '師兄姐', '會館負責人', '行政助理'];
const Q_ROLES = ['組長', '行政助理', '會館負責人'];
const BADGES = [3, 7, 14, 21, 30];
const RESCUE_DAYS = 7, MAX_SHARES = 2;
const CARD_CHUNK = 45000;

// ───────── 資料存取（正式用資料庫；測試時換成記憶體版）─────────
export type Row = Record<string, any>;
export interface Store {
  select(sheet: string, ek?: string): Promise<Row[]>;     // 依 id 排序；ek＝只取 email 欄（轉小寫）等於這個值的
  insert(sheet: string, data: Row): Promise<number>;
  patch(id: number, patch: Row): Promise<void>;
  remove(id: number): Promise<void>;
}

// ───────── 小工具 ─────────
const D_RE = /^\d{4}-\d{2}-\d{2}$/;
function parseTime(v: any): Date {
  if (v instanceof Date) return v;
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?$/.test(s)) return new Date(s.replace(' ', 'T') + '+08:00');   // 沒寫時區的一律當台北時間
  return new Date(s);
}
const TPE = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' });
function fmtDate(d: any): string {
  if (typeof d === 'string' && D_RE.test(d)) return d;
  return TPE.format(parseTime(d));
}
const nowIso = () => new Date().toISOString();
const today = () => fmtDate(new Date());
const daysBetween = (a: any, b: any) => Math.round((new Date(fmtDate(b)).getTime() - new Date(fmtDate(a)).getTime()) / 86400000);
const addDays = (dateStr: string, n: number) => fmtDate(new Date(new Date(dateStr).getTime() + n * 86400000));
const dowOf = (dateStr: string) => { const d = new Date(dateStr + 'T12:00:00Z').getUTCDay(); return d === 0 ? 7 : d; };   // 1＝週一 … 7＝週日
function split(s: any): string[] { return String(s || '').split(/[,，、]/).map(x => x.trim()).filter(x => x); }
const low = (s: any) => String(s == null ? '' : s).toLowerCase();
function normClass(c: string) { for (const k in OLD_CLASS) if (c.indexOf(k) === 0) return OLD_CLASS[k] + c.slice(k.length); return c; }
const classesOf = (s: any) => split(s).map(normClass);
class CodeErr extends Error { code: string; constructor(code: string, msg: string) { super(msg); this.code = code; } }

type Env = (k: string) => string | undefined;
export interface Deps { store: Store; env: Env; fetch: typeof fetch; uuid: () => string; }

// ───────── 一次請求的所有功能 ─────────
export class Api {
  cur: { uid: string; name: string } | null;
  bgTasks: Promise<any>[] = [];
  private memo = new Map<string, Promise<Row[]>>();
  private meCache: any = null;
  constructor(private d: Deps, cur: { uid: string; name: string } | null) { this.cur = cur; }

  // 資料
  async rows(name: string, ek?: string): Promise<Row[]> {
    const key = name + '|' + (ek || '');
    let p = this.memo.get(key);
    if (!p) { p = this.d.store.select(name, ek); this.memo.set(key, p); p.catch(() => this.memo.delete(key)); }
    return (await p).map(o => Object.assign({}, o));
  }
  private dirty(name: string) { for (const k of [...this.memo.keys()]) if (k.startsWith(name + '|')) this.memo.delete(k); }
  async append(name: string, data: Row): Promise<number> { this.dirty(name); return await this.d.store.insert(name, data); }
  async patch(name: string, id: number, p: Row) { this.dirty(name); await this.d.store.patch(id, p); }
  async del(name: string, id: number) { this.dirty(name); await this.d.store.remove(id); }
  bg(p: Promise<any>) { this.bgTasks.push(p.catch(() => {})); }

  // 推播（失敗不影響原本的動作；對方沒加好友就送不到）。一般動作放到背景送，不讓人等
  async pushTo(rawUid: any, text: string): Promise<boolean> {
    try {
      const token = this.d.env('LINE_MSG_TOKEN');
      if (!token || !/^U[0-9a-f]{32}$/i.test(String(rawUid).trim())) return false;
      const msg = String(text) + (APP_LINK ? '\n\n打開禪修生活：' + APP_LINK : '');
      const res = await this.d.fetch('https://api.line.me/v2/bot/message/push', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ to: String(rawUid).trim(), messages: [{ type: 'text', text: msg.slice(0, 4900) }] })
      });
      return res.status === 200;
    } catch (_e) { return false; }
  }
  async pushKey(key: string, text: string): Promise<boolean> {
    const m = (await this.rows('成員', low(key))).find(x => low(x['email']) === low(key));
    return m ? await this.pushTo(m['email'], text) : false;
  }
  async pushRoles(roles: string[], text: string) {
    const want = (roles || []).filter(x => x);
    const ms = (await this.rows('成員')).filter(m => split(m['角色']).some(r => want.includes(r)));
    await Promise.all(ms.map(m => this.pushTo(m['email'], text)));
  }

  // 目前是誰
  async getMe(): Promise<any> {
    if (this.meCache) return this.meCache;
    const key = this.cur ? low(this.cur.uid) : '';
    const m = key ? (await this.rows('成員', key)).find(x => low(x['email']) === key) : null;
    if (!m) {
      this.meCache = { email: key, name: '', roles: [], classes: [], unbound: true, lineName: this.cur ? this.cur.name : '', pending: key ? await this.hasPendingJoin(key) : false };
    } else {
      this.meCache = { email: key, name: m['姓名'], roles: split(m['角色']), classes: classesOf(m['報名班別']).filter(c => CLASS_LIST.includes(c)), font: Math.min(2, Math.max(0, Number(m['字體大小']) || 0)) };
    }
    return this.meCache;
  }
  async need(role?: string): Promise<any> {
    const me = await this.getMe();
    if (!me.roles.length) throw new Error('請先由行政助理加入名單');
    if (role && !me.roles.includes(role)) throw new Error('沒有權限');
    return me;
  }
  isStaff(me: any) { return me.roles.includes(R.ADMIN) || me.roles.includes(R.OWNER); }
  async memberNames(): Promise<Record<string, string>> {
    const o: Record<string, string> = {};
    (await this.rows('成員')).forEach(m => (o[low(m['email'])] = m['姓名']));
    return o;
  }

  // ───────── 公告 ─────────
  async getAnnouncements() {
    await this.need();
    const now = new Date();
    return (await this.rows('公告')).filter(a => a['到期時間'] && parseTime(a['到期時間']) > now).map(a => ({ title: a['標題'], body: a['內容'] }));
  }
  async addAnnouncement(title: string, body: string, expires: string) {
    await this.need(R.ADMIN);
    await this.append('公告', { 標題: title, 內容: body, 到期時間: expires });
    return true;
  }

  // ───────── 行事曆 ─────────
  async getCalendar() {
    const me = await this.need();
    const t = today();
    return (await this.rows('行事曆'))
      .filter(e => fmtDate(e['日期']) >= t)
      .filter(e => {
        if (e['類型'] === '一般活動' || !e['類型']) return true;
        if (this.isStaff(me)) return true;
        return split(e['通知對象']).some(x => me.roles.includes(x));
      })
      .map(e => ({ title: e['標題'], date: fmtDate(e['日期']), time: String(e['時間'] || ''), type: e['類型'], targets: this.isStaff(me) ? split(e['通知對象']) : [] }))
      .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  }
  async addEvent(title: string, date: string, time: string, type: string, targets: string[]) {
    await this.need(R.ADMIN);
    const pushIt = (type === '開會通知' || type === '義工提醒') && (targets || []).length;
    await this.append('行事曆', { 標題: title, 日期: date, 時間: time, 類型: type, 通知對象: (targets || []).join(','), 發布時間: nowIso(), 已通知發布: pushIt ? nowIso() : '', 已通知當天: '' });
    if (pushIt) this.bg(this.pushRoles(targets, '【' + type + '】' + title + '\n' + date + (time ? ' ' + time : '')));
    return true;
  }

  // ───────── 行事曆圖卡 ─────────
  private async removeCardRows() {
    const rs = (await this.rows('圖卡')).filter(x => x['名稱'] === '行事曆');
    await Promise.all(rs.map(r => this.del('圖卡', r._row)));
  }
  async setCalendarCard(dataUrl: string) {
    await this.need(R.ADMIN);
    if (!/^data:image\/(jpeg|png);base64,/.test(String(dataUrl))) throw new Error('請選擇圖片檔');
    if (dataUrl.length > 1500000) throw new Error('圖片太大，請換一張小一點的');
    await this.removeCardRows();
    const now = nowIso();
    for (let i = 0, n = 0; i < dataUrl.length; i += CARD_CHUNK, n++) await this.append('圖卡', { 名稱: '行事曆', 順序: n, 資料: dataUrl.slice(i, i + CARD_CHUNK), 更新時間: now });
    return true;
  }
  async getCalendarCard() {
    await this.need();
    const parts = (await this.rows('圖卡')).filter(x => x['名稱'] === '行事曆').sort((a, b) => a['順序'] - b['順序']);
    return parts.length ? parts.map(x => x['資料']).join('') : '';
  }
  async removeCalendarCard() { await this.need(R.ADMIN); await this.removeCardRows(); return true; }

  // ───────── 請假、感想與提問 ─────────
  async requestLeave(classDate: string) {
    const me = await this.need();
    if (!D_RE.test(classDate)) throw new Error('請選擇請假的日期');
    const dup = (await this.rows('請假', me.email)).some(x => fmtDate(x['上課日期']) === classDate);
    if (dup) throw new Error('這一天已經請假了');
    await this.append('請假', { 時間: nowIso(), email: me.email, 姓名: me.name, 上課日期: classDate });
    return '歡迎聯絡會館，找時間補課';
  }
  async myLeaves() {
    const me = await this.need();
    const t = today();
    return (await this.rows('請假', me.email)).filter(x => fmtDate(x['上課日期']) >= t).map(x => ({ id: x._row, date: fmtDate(x['上課日期']) })).sort((a, b) => a.date.localeCompare(b.date));
  }
  async cancelLeave(id: number) {
    const me = await this.need();
    const r = (await this.rows('請假', me.email)).find(x => x._row === id);
    if (!r) throw new Error('沒有權限');
    await this.del('請假', id);
    return true;
  }
  async saveRecord(kind: string, text: string) {
    const me = await this.need();
    await this.append('感想與提問', { 時間: nowIso(), email: me.email, 類型: kind, 內容: text });
    return true;
  }
  async listLeaves() {
    await this.need(R.ADMIN);
    const t = today();
    return (await this.rows('請假')).filter(x => fmtDate(x['上課日期']) >= t).map(x => ({ name: x['姓名'], date: fmtDate(x['上課日期']) })).sort((a, b) => a.date.localeCompare(b.date));
  }
  async listQuestions() {
    await this.need(R.ADMIN);
    return (await this.rows('感想與提問')).filter(x => x['類型'] === '提問').map(x => ({ date: fmtDate(x['時間']), text: x['內容'] }));
  }

  // ───────── 禪定紀錄與我的紀錄 ─────────
  async logSit(minutes: number) {
    const me = await this.need();
    await this.append('禪定紀錄', { 時間: nowIso(), email: me.email, 日期: today(), 分鐘: minutes, 方式: '禪定' });
    return true;
  }
  async getMyStats() {
    const me = await this.need();
    const t = today();
    const wsMs = new Date(t).getTime() - ((new Date(t).getUTCDay() + 6) % 7) * 86400000, weMs = wsMs + 6 * 86400000;
    const inWeek = (d: any) => { const x = new Date(fmtDate(d)).getTime(); return x >= wsMs && x <= weMs; };
    const [mySits, myAtt] = await Promise.all([this.rows('禪定紀錄', me.email), this.rows('出勤', me.email)]);
    const uniq = (a: Row[]) => Array.from(new Set(a.map(x => fmtDate(x['日期']))));
    const mins = (a: Row[]) => a.reduce((s, x) => s + Number(x['分鐘'] || 0), 0);
    return {
      weekClassDays: uniq(myAtt.filter(x => inWeek(x['日期']))).length,
      weekSitDays: uniq(mySits.filter(x => inWeek(x['日期']))).length,
      weekSitMinutes: mins(mySits.filter(x => inWeek(x['日期']))),
      totalClassDays: uniq(myAtt).length,
      totalSitDays: uniq(mySits).length,
      totalSitMinutes: mins(mySits)
    };
  }
  async getMyFeels() {
    const me = await this.need();
    return (await this.rows('感想與提問', me.email)).filter(x => x['類型'] === '感想').map(x => ({ date: fmtDate(x['時間']), text: x['內容'] })).reverse().slice(0, 50);
  }

  // ───────── 值得紀念的一刻 ─────────
  private async ownMilestone(id: number, me: any) {
    const r = (await this.rows('紀念')).find(x => x._row === id);
    if (!r || low(r['擁有者email']) !== me.email) throw new Error('沒有權限');
    return r;
  }
  private dateOk(d: any) { return D_RE.test(String(d)) ? String(d) : today(); }
  async saveMilestone(date: string, text: string, shareTo: string[]) {
    const me = await this.need();
    if (!text || !String(text).trim()) throw new Error('請先寫下內容');
    await this.append('紀念', { 擁有者email: me.email, 日期: this.dateOk(date), 內容: String(text).trim(), 分享給: (await this.cleanTargets(shareTo)).join(',') });
    return true;
  }
  async getMyMilestones() {
    const me = await this.need();
    return (await this.rows('紀念')).filter(x => low(x['擁有者email']) === me.email)
      .map(x => ({ id: x._row, date: fmtDate(x['日期']), text: x['內容'], shared: split(x['分享給']) }))
      .sort((a, b) => b.date.localeCompare(a.date));
  }
  async updateMilestone(id: number, date: string, text: string) {
    const me = await this.need();
    await this.ownMilestone(id, me);
    if (!text || !String(text).trim()) throw new Error('請先寫下內容');
    await this.patch('紀念', id, { 日期: this.dateOk(date), 內容: String(text).trim() });
    return true;
  }
  async setMilestoneShare(id: number, targets: string[]) {
    const me = await this.need();
    await this.ownMilestone(id, me);
    await this.patch('紀念', id, { 分享給: (await this.cleanTargets(targets)).join(',') });
    return true;
  }
  async deleteMilestone(id: number) {
    const me = await this.need();
    await this.ownMilestone(id, me);
    await this.del('紀念', id);
    return true;
  }
  async getMilestonesSharedWithMe() {
    const me = await this.need();
    const names = await this.memberNames();
    return (await this.rows('紀念')).filter(x => low(x['擁有者email']) !== me.email && this.targetsHitMe(split(x['分享給']), me))
      .map(x => ({ owner: names[low(x['擁有者email'])] || x['擁有者email'], date: fmtDate(x['日期']), text: x['內容'] }))
      .sort((a, b) => b.date.localeCompare(a.date));
  }

  // ───────── 我的接引 ─────────
  private personShare(rows: Row[], name: string) {
    const s = rows.filter(x => x['名字'] === name && x['類型'] === '整個人分享');
    return s.length ? split(s[s.length - 1]['分享給']) : [];
  }
  private async cleanTargets(t: any): Promise<string[]> {
    const emails = (await this.rows('成員')).map(m => low(m['email']));
    return (t || []).map((x: any) => String(x).trim()).filter((x: string) => SHARE_ROLES.includes(x) || emails.includes(x.toLowerCase()));
  }
  private targetsHitMe(targets: string[], me: any) { return targets.some(t => me.roles.includes(t) || t.toLowerCase() === me.email); }
  async listShareablePeople() {
    const me = await this.need();
    return (await this.rows('成員')).filter(m => low(m['email']) !== me.email && split(m['角色']).some(r => r !== R.NEW)).map(m => ({ name: m['姓名'], email: low(m['email']) }));
  }
  async listGuide() {
    const me = await this.need();
    const mine = (await this.rows('接引')).filter(x => low(x['擁有者email']) === me.email);
    const byName: Record<string, any> = {};
    mine.forEach(x => {
      const n = x['名字'];
      byName[n] = byName[n] || { name: n, shared: this.personShare(mine, n), logs: [] };
      if (x['類型'] === '聯絡' || x['類型'] === '感想') byName[n].logs.push({ id: x._row, date: fmtDate(x['日期']), kind: x['類型'], note: x['內容'], shared: split(x['分享給']) });
    });
    return Object.keys(byName).map(k => byName[k]);
  }
  async addGuidePerson(name: string) {
    const me = await this.need();
    await this.append('接引', { 擁有者email: me.email, 名字: name, 日期: today(), 類型: '建立', 內容: '', 分享給: '' });
    return true;
  }
  async addGuideLog(name: string, date: string, kind: string, note: string, shareTo: string[]) {
    const me = await this.need();
    await this.append('接引', { 擁有者email: me.email, 名字: name, 日期: date, 類型: kind, 內容: note, 分享給: (await this.cleanTargets(shareTo)).join(',') });
    return true;
  }
  async setPersonShare(name: string, targets: string[]) {
    const me = await this.need();
    await this.append('接引', { 擁有者email: me.email, 名字: name, 日期: today(), 類型: '整個人分享', 內容: '', 分享給: (await this.cleanTargets(targets)).join(',') });
    return true;
  }
  async setLogShare(rowId: number, targets: string[]) {
    const me = await this.need();
    const r = (await this.rows('接引')).find(x => x._row === rowId);
    if (!r || low(r['擁有者email']) !== me.email) throw new Error('沒有權限');
    await this.patch('接引', rowId, { 分享給: (await this.cleanTargets(targets)).join(',') });
    return true;
  }
  async getSharedWithMe() {
    const me = await this.need();
    const owners = await this.memberNames();
    const all = await this.rows('接引');
    const out: any[] = [];
    all.forEach(x => {
      const owner = low(x['擁有者email']);
      if (owner === me.email) return;
      if (x['類型'] !== '聯絡' && x['類型'] !== '感想') return;
      const ownerRows = all.filter(y => low(y['擁有者email']) === owner);
      const targets = split(x['分享給']).concat(this.personShare(ownerRows, x['名字']));
      if (!this.targetsHitMe(targets, me)) return;
      out.push({ owner: owners[owner] || owner, name: x['名字'], date: fmtDate(x['日期']), kind: x['類型'], note: x['內容'] });
    });
    return out.reverse();
  }

  // ───────── 出勤、分配與兩週沒來的提醒 ─────────
  async setAttendanceUpdated(date: string) {
    await this.need(R.ADMIN);
    const r = (await this.rows('設定')).find(x => x['項目'] === '出勤更新到');
    if (r) await this.patch('設定', r._row, { 值: date }); else await this.append('設定', { 項目: '出勤更新到', 值: date });
    return true;
  }
  private async attendanceStatus() {
    const r = (await this.rows('設定')).find(x => x['項目'] === '出勤更新到');
    return { date: r && r['值'] ? fmtDate(r['值']) : '', fresh: true };
  }
  async getAttendanceStatus() { await this.need(R.ADMIN); return await this.attendanceStatus(); }
  async assignLeader(newcomerEmail: string, leaderEmail: string) {
    await this.need(R.ADMIN);
    const r = (await this.rows('成員', low(newcomerEmail))).find(x => low(x['email']) === low(newcomerEmail));
    if (!r) throw new Error('找不到這位師兄姐');
    await this.patch('成員', r._row, { 組長email: leaderEmail || '' });
    return true;
  }
  private async newcomersStatus() {
    const att = await this.rows('出勤');
    const last: Record<string, string> = {};
    att.forEach(a => { const k = low(a['email']), d = fmtDate(a['日期']); if (!last[k] || d > last[k]) last[k] = d; });
    const remind = await this.rows('提醒');
    return (await this.rows('成員')).filter(m => split(m['角色']).includes(R.NEW)).map(m => {
      const k = low(m['email']);
      const days = last[k] ? daysBetween(last[k], new Date()) : null;
      const mine = remind.filter(x => low(x['師兄姐email']) === k);
      const lastRemind = mine[mine.length - 1];
      return { email: m['email'], name: m['姓名'], leader: low(m['組長email'] || '').trim(), daysSince: days,
        manual: !!lastRemind && lastRemind['方式'] === '手動' && !lastRemind['已聯絡時間'], contacted: !!lastRemind && !!lastRemind['已聯絡時間'] };
    });
  }
  private shouldRemind(n: any, fresh: boolean) { return n.daysSince !== null && n.daysSince >= AWAY_DAYS && (fresh || n.manual); }
  async getNewcomers() {
    const me = await this.need();
    const st = await this.attendanceStatus();
    const all = await this.newcomersStatus();
    let list: any[] = [];
    if (me.roles.includes(R.ADMIN)) list = all;
    else {
      if (me.roles.includes(R.LEADER)) list = list.concat(all.filter(n => n.leader === me.email));
      if (me.roles.includes(R.OWNER)) list = list.concat(all.filter(n => !n.leader));
    }
    return list.map(n => ({ email: n.email, name: n.name, hasLeader: !!n.leader, daysSince: n.daysSince,
      needCare: this.shouldRemind(n, st.fresh) && !n.contacted, contacted: n.contacted,
      canManualRemind: n.daysSince !== null && n.daysSince >= AWAY_DAYS && !this.shouldRemind(n, st.fresh) }));
  }
  async manualRemind(newcomerEmail: string) {
    const me = await this.need(R.ADMIN);
    const n = (await this.newcomersStatus()).find(x => low(x.email) === low(newcomerEmail));
    if (!n) throw new Error('找不到這位師兄姐');
    await this.append('提醒', { 時間: nowIso(), 師兄姐email: n.email, 對象: n.leader ? R.LEADER : R.OWNER, 方式: '手動', 處理人: me.email, 已聯絡時間: '' });
    return true;
  }
  async markContacted(newcomerEmail: string) {
    const me = await this.need();
    if (!me.roles.includes(R.LEADER) && !me.roles.includes(R.OWNER)) throw new Error('沒有權限');
    const rows = (await this.rows('提醒')).filter(x => low(x['師兄姐email']) === low(newcomerEmail));
    const open = rows.reverse().find(x => !x['已聯絡時間']);
    if (open) await this.patch('提醒', open._row, { 已聯絡時間: nowIso() });
    else await this.append('提醒', { 時間: nowIso(), 師兄姐email: newcomerEmail, 對象: me.roles.includes(R.LEADER) ? R.LEADER : R.OWNER, 方式: '自動', 處理人: me.email, 已聯絡時間: nowIso() });
    return true;
  }

  // ───────── 組長交流討論區 ─────────
  private canSeeThread(t: Row, me: any) {
    if (this.isStaff(me)) return true;
    if (low(t['建立者email']) === me.email) return true;
    if (split(t['邀請成員email']).map(x => x.toLowerCase()).includes(me.email)) return true;
    return split(t['邀請身分']).some(r => me.roles.includes(r));
  }
  private canCreateThread(me: any) { return me.roles.includes(R.LEADER) || me.roles.includes(R.ADMIN) || me.roles.includes(R.OWNER); }
  async discussionEntry() {
    const me = await this.need();
    return this.canCreateThread(me) || (await this.rows('討論')).some(t => this.canSeeThread(t, me));
  }
  async listThreads() {
    const me = await this.need();
    const names = await this.memberNames();
    const posts = await this.rows('討論留言');
    return (await this.rows('討論')).filter(t => this.canSeeThread(t, me)).map(t => ({
      id: t['討論ID'], title: t['標題'],
      who: split(t['邀請身分']).concat(split(t['邀請成員email']).map(e => names[e.toLowerCase()] || e)),
      count: posts.filter(p => p['討論ID'] === t['討論ID']).length
    })).reverse();
  }
  async getThread(id: string) {
    const me = await this.need();
    const t = (await this.rows('討論')).find(x => x['討論ID'] === id);
    if (!t || !this.canSeeThread(t, me)) throw new Error('沒有權限');
    return { id, title: t['標題'], posts: (await this.rows('討論留言')).filter(p => p['討論ID'] === id).map(p => ({ who: p['姓名'], date: fmtDate(p['時間']), text: p['內容'] })) };
  }
  async createThread(title: string, firstText: string, roles: string[], memberEmails: string[]) {
    const me = await this.need();
    if (!this.canCreateThread(me)) throw new Error('沒有權限');
    const rs = (roles || []).filter(r => THREAD_ROLES.includes(r));
    const ms = memberEmails || [];
    if (!title || !firstText) throw new Error('請填寫主題和想說的話');
    if (!rs.length && !ms.length) throw new Error('請至少邀請一位參與者');
    const id = this.d.uuid();
    await this.append('討論', { 討論ID: id, 標題: title, 建立者email: me.email, 建立時間: nowIso(), 邀請身分: rs.join(','), 邀請成員email: ms.join(',') });
    await this.append('討論留言', { 討論ID: id, 時間: nowIso(), email: me.email, 姓名: me.name, 內容: firstText });
    return id;
  }
  async replyThread(id: string, text: string) {
    const me = await this.need();
    const t = (await this.rows('討論')).find(x => x['討論ID'] === id);
    if (!t || !this.canSeeThread(t, me)) throw new Error('沒有權限');
    if (!text) throw new Error('請輸入內容');
    await this.append('討論留言', { 討論ID: id, 時間: nowIso(), email: me.email, 姓名: me.name, 內容: text });
    return true;
  }
  async listMembersForInvite() {
    const me = await this.need();
    if (!this.canCreateThread(me)) throw new Error('沒有權限');
    return (await this.rows('成員')).map(m => ({ name: m['姓名'], email: m['email'] }));
  }

  // ───────── 上課打卡 ─────────
  private async checkedToday(email: string) {
    const t = today();
    return (await this.rows('出勤', email)).some(a => fmtDate(a['日期']) === t);
  }
  private mySessions(me: any) { return CLASS_DEF.filter(c => me.classes.includes(c.id)); }
  private todayKind(me: any) {
    const dow = dowOf(today()), mine = this.mySessions(me);
    if (mine.some(c => c.dow === dow)) return '本班';
    const types = mine.map(c => c.type);
    if (CLASS_DEF.some(c => types.includes(c.type) && c.dow === dow)) return '補課';
    return null;
  }
  async getClassDefs() { await this.need(); return CLASS_DEF; }
  async getTodayCheckin() { const me = await this.need(); return { done: await this.checkedToday(me.email), kind: this.todayKind(me) }; }
  async checkinClass() {
    const me = await this.need();
    if (await this.checkedToday(me.email)) throw new Error('今天已經打過卡了');
    const kind = this.todayKind(me);
    if (!kind) throw new Error('今天沒有您可以上的課');
    if (kind === '補課') {
      await this.append('出勤', { 日期: today(), email: me.email, 姓名: me.name, 類型: '補課打卡' });
      await this.append('感想與提問', { 時間: nowIso(), email: me.email, 類型: '補課登記', 內容: today() });
    } else await this.append('出勤', { 日期: today(), email: me.email, 姓名: me.name, 類型: '打卡' });
    return kind;
  }

  // ───────── 補課預約 ─────────
  private makeupOut(x: Row) {
    return { id: x._row, email: low(x['email']), name: x['姓名'], wantDate: x['希望日期'] ? fmtDate(x['希望日期']) : '', wantTime: String(x['希望時段'] || ''),
      note: x['備註'], status: x['狀態'], date: x['確認日期'] ? fmtDate(x['確認日期']) : '', time: String(x['確認時間'] || '') };
  }
  private makeupTimes() { const a: string[] = []; for (let m = 11 * 60; m <= 17 * 60; m += 30) a.push(String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0')); return a; }
  private normTime(v: any) {
    const m = String(v == null ? '' : v).replace(/：/g, ':').match(/(\d{1,2}):(\d{2})/);
    return m ? String(Number(m[1])).padStart(2, '0') + ':' + m[2] : String(v || '').trim();
  }
  private checkMakeupSlot(date: string, time: string) {
    if (!D_RE.test(date)) throw new Error('請選擇日期');
    if (dowOf(date) > 5) throw new Error('補課只能約週一到週五');
    if (!this.makeupTimes().includes(time)) throw new Error('開始時間請選 11:00 到 17:00（收到的是「' + time + '」）');
  }
  async requestMakeup(wantDate: string, wantTime: string, note: string) {
    const me = await this.need();
    wantTime = this.normTime(wantTime);
    this.checkMakeupSlot(wantDate, wantTime);
    await this.append('補課預約', { 時間: nowIso(), email: me.email, 姓名: me.name, 希望日期: wantDate, 希望時段: wantTime || '', 備註: note || '', 狀態: '等待安排', 確認日期: '', 確認時間: '', 處理人: '' });
    this.bg(this.pushRoles([R.ADMIN], '【補課預約】' + me.name + ' 希望 ' + wantDate + ' ' + (wantTime || '') + ' 補課' + (note ? '（' + note + '）' : '') + '，請到「禪修生活」安排。'));
    return true;
  }
  async myMakeups() {
    const me = await this.need();
    return (await this.rows('補課預約', me.email)).filter(x => x['狀態'] !== '已取消').map(x => this.makeupOut(x)).reverse();
  }
  async listMakeups() {
    await this.need(R.ADMIN);
    return (await this.rows('補課預約')).filter(x => x['狀態'] === '等待安排' || x['狀態'] === '已安排').map(x => this.makeupOut(x));
  }
  async confirmMakeup(id: number, date: string, time: string) {
    const me = await this.need(R.ADMIN);
    const r = (await this.rows('補課預約')).find(x => x._row === id);
    if (!r) throw new Error('找不到這筆預約');
    time = this.normTime(time);
    this.checkMakeupSlot(date, time);
    await this.patch('補課預約', id, { 狀態: '已安排', 確認日期: date, 確認時間: time || '', 處理人: me.name });
    this.bg(this.pushKey(String(r['email']), '【補課已安排】' + date + ' ' + (time || '') + ' 請準時到會館。如需更改，請到「禪修生活」或聯絡會館。'));
    return true;
  }
  async completeMakeup(id: number) {
    await this.need(R.ADMIN);
    const r = (await this.rows('補課預約')).find(x => x._row === id);
    if (!r) throw new Error('找不到這筆預約');
    const d = r['確認日期'] ? fmtDate(r['確認日期']) : today();
    await this.patch('補課預約', id, { 狀態: '已完成' });
    await this.append('出勤', { 日期: d, email: r['email'], 姓名: r['姓名'], 類型: '補課打卡' });
    await this.append('感想與提問', { 時間: nowIso(), email: r['email'], 類型: '補課登記', 內容: d });
    return true;
  }
  async pendingMakeups() { await this.need(R.ADMIN); return (await this.rows('補課預約')).filter(x => x['狀態'] === '等待安排').length; }
  async cancelMakeup(id: number) {
    const me = await this.need();
    const r = (await this.rows('補課預約')).find(x => x._row === id);
    if (!r) throw new Error('找不到這筆預約');
    if (low(r['email']) !== me.email && !me.roles.includes(R.ADMIN)) throw new Error('沒有權限');
    await this.patch('補課預約', id, { 狀態: '已取消' });
    return true;
  }

  // ───────── 補點名 ─────────
  async markAttendance(email: string, date: string) {
    const me = await this.need();
    if (!D_RE.test(date)) throw new Error('請選擇日期');
    const diff = daysBetween(date, new Date());
    if (diff < 0) throw new Error('不能補未來的日期');
    if (diff > 30) throw new Error('只能補最近 30 天內的日子');
    const n = (await this.newcomersStatus()).find(x => low(x.email) === low(email));
    if (!n) throw new Error('找不到這位師兄姐');
    const ok = me.roles.includes(R.ADMIN) || (me.roles.includes(R.LEADER) && n.leader === me.email) || (me.roles.includes(R.OWNER) && !n.leader);
    if (!ok) throw new Error('沒有權限');
    const dup = (await this.rows('出勤', low(n.email))).some(a => fmtDate(a['日期']) === date);
    if (dup) throw new Error('這一天已經有上課紀錄');
    await this.append('出勤', { 日期: date, email: n.email, 姓名: n.name, 類型: '補點名' });
    return true;
  }

  // ───────── 提問與回覆 ─────────
  private async leaderOf(email: string) {
    const m = (await this.rows('成員', low(email))).find(x => low(x['email']) === low(email));
    return m ? low(m['組長email'] || '').trim() : '';
  }
  private async canSeeQ(q: Row, me: any) {
    const asker = low(q['email']);
    if (asker === me.email) return true;
    const to = split(q['收件身分']);
    if (to.includes('行政助理') && me.roles.includes(R.ADMIN)) return true;
    if (to.includes('會館負責人') && me.roles.includes(R.OWNER)) return true;
    if (to.includes('組長') && me.roles.includes(R.LEADER) && (await this.leaderOf(asker)) === me.email) return true;
    return false;
  }
  async askQuestion(text: string, targets: string[]) {
    const me = await this.need();
    if (!text || !String(text).trim()) throw new Error('請先寫下想問的事');
    let to = (targets || []).filter(x => Q_ROLES.includes(x));
    if (!to.length) throw new Error('請至少選一位要問的對象');
    let redirected = false;
    if (to.includes('組長') && !(await this.leaderOf(me.email))) {
      to = to.filter(x => x !== '組長');
      if (!to.includes('行政助理')) to.push('行政助理');
      redirected = true;
    }
    await this.append('提問', { ID: this.d.uuid(), 時間: nowIso(), email: me.email, 姓名: me.name, 內容: String(text).trim(), 收件身分: to.join(','), 提問者已讀時間: nowIso() });
    return { sent: to, redirected };
  }
  private async repliesOf(id: string) { return (await this.rows('提問回覆')).filter(r => r['提問ID'] === id); }
  async myQuestions() {
    const me = await this.need();
    const replies = await this.rows('提問回覆');
    return (await this.rows('提問', me.email)).filter(q => low(q['email']) === me.email).map(q => {
      const rs = replies.filter(r => r['提問ID'] === q['ID']), read = parseTime(q['提問者已讀時間']);
      return { id: q['ID'], date: fmtDate(q['時間']), text: q['內容'], to: split(q['收件身分']), replyCount: rs.length,
        hasNew: rs.some(r => low(r['email']) !== me.email && parseTime(r['時間']) > read) };
    }).reverse();
  }
  async receivedQuestions() {
    const me = await this.need();
    const replies = await this.rows('提問回覆');
    const out: any[] = [];
    for (const q of await this.rows('提問')) {
      if (low(q['email']) === me.email || !(await this.canSeeQ(q, me))) continue;
      const asker = low(q['email']), rs = replies.filter(r => r['提問ID'] === q['ID']);
      out.push({ id: q['ID'], name: q['姓名'], date: fmtDate(q['時間']), text: q['內容'], replyCount: rs.length, unanswered: !rs.some(r => low(r['email']) !== asker) });
    }
    return out.reverse();
  }
  async getQuestion(id: string) {
    const me = await this.need();
    const q = (await this.rows('提問')).find(x => x['ID'] === id);
    if (!q || !(await this.canSeeQ(q, me))) throw new Error('沒有權限');
    const asker = low(q['email']);
    if (asker === me.email) await this.patch('提問', q._row, { 提問者已讀時間: nowIso() });
    return {
      id, name: q['姓名'], date: fmtDate(q['時間']), text: q['內容'], to: split(q['收件身分']), isAsker: asker === me.email,
      replies: (await this.repliesOf(id)).map(r => ({ who: r['姓名'], date: fmtDate(r['時間']), text: r['內容'], byAsker: low(r['email']) === asker, mine: low(r['email']) === me.email }))
    };
  }
  async replyQuestion(id: string, text: string) {
    const me = await this.need();
    const q = (await this.rows('提問')).find(x => x['ID'] === id);
    if (!q || !(await this.canSeeQ(q, me))) throw new Error('沒有權限');
    if (!text || !String(text).trim()) throw new Error('請輸入內容');
    await this.append('提問回覆', { 提問ID: id, 時間: nowIso(), email: me.email, 姓名: me.name, 內容: String(text).trim() });
    return true;
  }
  async questionBadge() {
    return (await this.myQuestions()).filter(x => x.hasNew).length + (await this.receivedQuestions()).filter(x => x.unanswered).length;
  }

  // ───────── 連續天數、徽章、森林與補打卡 ─────────
  private async sitMap(email: string) {
    const m: Record<string, string> = {};
    (await this.rows('禪定紀錄', email)).forEach(x => { m[fmtDate(x['日期'])] = x['方式']; });
    return m;
  }
  async getStreak() {
    const me = await this.need();
    const m = await this.sitMap(me.email);
    const t = today();
    let d = m[t] ? t : addDays(t, -1), streak = 0, shares = 0;
    while (m[d]) { streak++; if (m[d] === '補打卡-分享') shares++; d = addDays(d, -1); }
    const dates = Object.keys(m).sort();
    let best = 0, trees = 0, run = 0, prev: string | null = null;
    dates.forEach(x => {
      run = (prev && addDays(prev, 1) === x) ? run + 1 : 1;
      prev = x;
      if (run > best) best = run;
      if (run % 30 === 0) trees++;
    });
    const registered = (await this.rows('感想與提問', me.email)).filter(x => x['類型'] === '補課登記').length;
    const used = Object.keys(m).filter(x => m[x] === '補打卡-補課').length;
    const missed: string[] = [];
    for (let i = 1; i <= RESCUE_DAYS; i++) { const x = addDays(t, -i); if (!m[x]) missed.push(x); }
    return { today: t, doneToday: !!m[t], streak, best, trees, badges: BADGES.filter(b => b <= best), credits: Math.max(0, registered - used), sharesLeft: Math.max(0, MAX_SHARES - shares), missed };
  }
  async registerMakeupClass(classDate: string) {
    const me = await this.need();
    if (!D_RE.test(classDate)) throw new Error('日期格式不對');
    await this.append('感想與提問', { 時間: nowIso(), email: me.email, 類型: '補課登記', 內容: classDate });
    return true;
  }
  async makeupCheckin(date: string, how: string, text: string) {
    const me = await this.need();
    const st = await this.getStreak();
    if (st.missed.indexOf(date) < 0) throw new Error('這一天不能補打卡（只能補最近 7 天內漏掉的日子）');
    if (how === '補課') {
      if (st.credits < 1) throw new Error('目前沒有補打卡額度，請先登記補課');
      await this.append('禪定紀錄', { 時間: nowIso(), email: me.email, 日期: date, 分鐘: 0, 方式: '補打卡-補課' });
    } else if (how === '分享') {
      if (!text || !String(text).trim()) throw new Error('請先寫下想分享的感想');
      if (st.sharesLeft < 1) throw new Error('這一段連續中，分享補打卡已用完');
      await this.append('感想與提問', { 時間: nowIso(), email: me.email, 類型: '感想', 內容: text });
      await this.append('禪定紀錄', { 時間: nowIso(), email: me.email, 日期: date, 分鐘: 0, 方式: '補打卡-分享' });
    } else throw new Error('方式不對');
    return await this.getStreak();
  }

  // ───────── 行政助理：成員管理 ─────────
  async listMembers() {
    await this.need(R.ADMIN);
    return (await this.rows('成員')).map(m => ({ email: low(m['email']), name: m['姓名'], roles: split(m['角色']), leader: low(m['組長email'] || ''), classes: classesOf(m['報名班別']) }));
  }
  async getClassList() { await this.need(); return CLASS_LIST; }
  async setMemberClasses(email: string, classes: string[]) {
    await this.need(R.ADMIN);
    const r = (await this.rows('成員', low(email))).find(m => low(m['email']) === low(email));
    if (!r) throw new Error('找不到這位成員');
    await this.patch('成員', r._row, { 報名班別: (classes || []).filter(c => CLASS_LIST.includes(c)).join(',') });
    return true;
  }
  async setFontLevel(level: number) {
    const me = await this.need();
    const r = (await this.rows('成員', me.email)).find(m => low(m['email']) === me.email);
    await this.patch('成員', r!._row, { 字體大小: Math.min(2, Math.max(0, Number(level) || 0)) });
    return true;
  }
  async setMemberRoles(email: string, roles: string[]) {
    const me = await this.need(R.ADMIN);
    email = low(email);
    if (email === me.email) throw new Error('不能修改自己的身分');
    const r = (await this.rows('成員', email)).find(m => low(m['email']) === email);
    if (!r) throw new Error('找不到這位成員');
    const rs = (roles || []).filter(x => ALL_ROLES.includes(x));
    if (!rs.length) throw new Error('至少要有一個身分');
    await this.patch('成員', r._row, { 角色: rs.join(',') });
    return true;
  }

  // ───────── 加入申請 ─────────
  private async hasPendingJoin(key: string) { return (await this.rows('加入申請')).some(x => low(x['LINE userId']) === key && x['狀態'] === '等待'); }
  async requestJoin(realName: string) {
    const me = await this.getMe();
    if (!me.unbound) throw new Error('您已經在名單中');
    const name = String(realName || '').trim().slice(0, 30);
    if (!name) throw new Error('請輸入您的姓名');
    const pend = (await this.rows('加入申請')).filter(x => low(x['LINE userId']) === me.email && x['狀態'] === '等待');
    if (pend.length) await this.patch('加入申請', pend[0]._row, { 姓名: name });
    else await this.append('加入申請', { 時間: nowIso(), 'LINE userId': this.cur!.uid, LINE名稱: this.cur!.name, 姓名: name, 狀態: '等待' });
    this.bg(this.pushRoles([R.ADMIN], '【新的加入申請】' + name + '（LINE：' + this.cur!.name + '）想加入禪修生活，請到「成員」核准。'));
    return true;
  }
  async listJoinRequests() {
    await this.need(R.ADMIN);
    return (await this.rows('加入申請')).filter(x => x['狀態'] === '等待').map(x => ({ id: x._row, name: x['姓名'], lineName: x['LINE名稱'], date: fmtDate(x['時間']) }));
  }
  async pendingJoins() { await this.need(R.ADMIN); return (await this.rows('加入申請')).filter(x => x['狀態'] === '等待').length; }
  async approveJoin(id: number) {
    await this.need(R.ADMIN);
    const r = (await this.rows('加入申請')).find(x => x._row === id);
    if (!r || r['狀態'] !== '等待') throw new Error('這筆申請已經處理過了');
    const uid = String(r['LINE userId']).trim();
    if ((await this.rows('成員', low(uid))).some(m => low(m['email']) === low(uid))) throw new Error('這個人已經在名單中');
    await this.append('成員', { email: uid, 姓名: r['姓名'], 角色: R.NEW, 組長email: '', 報名班別: '', 字體大小: '' });
    await this.patch('加入申請', r._row, { 狀態: '已核准' });
    this.bg(this.pushTo(uid, '歡迎加入禪修生活！現在可以打開使用了。'));
    return true;
  }
  async rejectJoin(id: number) {
    await this.need(R.ADMIN);
    const r = (await this.rows('加入申請')).find(x => x._row === id);
    if (!r || r['狀態'] !== '等待') throw new Error('這筆申請已經處理過了');
    await this.patch('加入申請', r._row, { 狀態: '未通過' });
    return true;
  }

  // ───────── 每日工作（每天早上由排程呼叫）：當天活動提醒、兩週沒來提醒 ─────────
  async dailyJob() {
    const t = today();
    for (const e of await this.rows('行事曆')) {
      if ((e['類型'] === '開會通知' || e['類型'] === '義工提醒') && fmtDate(e['日期']) === t && !e['已通知當天']) {
        await this.pushRoles(split(e['通知對象']), '【今天】' + e['標題'] + (e['時間'] ? '　' + e['時間'] : ''));
        await this.patch('行事曆', e._row, { 已通知當天: nowIso() });
      }
    }
    const att = await this.rows('出勤'), lastAtt: Record<string, string> = {};
    att.forEach(a => { const k = low(a['email']), d = fmtDate(a['日期']); if (!lastAtt[k] || d > lastAtt[k]) lastAtt[k] = d; });
    const remind = await this.rows('提醒');
    let sent = 0;
    for (const n of await this.newcomersStatus()) {
      if (n.daysSince === null || n.daysSince < AWAY_DAYS) continue;
      const k = low(n.email);
      if (remind.some(x => low(x['師兄姐email']) === k && fmtDate(x['時間']) > lastAtt[k])) continue;
      const msg = '【關心提醒】' + n.name + ' 已經 ' + n.daysSince + ' 天沒來上課了，請關心一下，聯絡後到「禪修生活」按「已聯絡關心」。';
      if (n.leader) await this.pushKey(n.leader, msg); else await this.pushRoles([R.OWNER], msg);
      await this.append('提醒', { 時間: nowIso(), 師兄姐email: n.email, 對象: n.leader ? R.LEADER : R.OWNER, 方式: '推播', 處理人: 'system', 已聯絡時間: '' });
      sent++;
    }
    return { ok: true, remindersSent: sent };
  }
}

// 畫面可以呼叫的功能清單（沒列在這裡的，外面一律叫不動）
export const API_FNS = new Set([
  'getMe', 'getAnnouncements', 'addAnnouncement', 'getCalendar', 'addEvent', 'setCalendarCard', 'getCalendarCard', 'removeCalendarCard',
  'requestLeave', 'myLeaves', 'cancelLeave', 'saveRecord', 'listLeaves', 'listQuestions', 'logSit', 'getMyStats', 'getMyFeels',
  'saveMilestone', 'getMyMilestones', 'updateMilestone', 'setMilestoneShare', 'deleteMilestone', 'getMilestonesSharedWithMe',
  'listShareablePeople', 'listGuide', 'addGuidePerson', 'addGuideLog', 'setPersonShare', 'setLogShare', 'getSharedWithMe',
  'assignLeader', 'getNewcomers', 'manualRemind', 'markContacted', 'discussionEntry', 'listThreads', 'getThread', 'createThread',
  'replyThread', 'listMembersForInvite', 'getClassDefs', 'getTodayCheckin', 'checkinClass', 'requestMakeup', 'myMakeups',
  'listMakeups', 'confirmMakeup', 'completeMakeup', 'pendingMakeups', 'cancelMakeup', 'markAttendance', 'askQuestion',
  'myQuestions', 'receivedQuestions', 'getQuestion', 'replyQuestion', 'questionBadge', 'getStreak', 'registerMakeupClass',
  'makeupCheckin', 'listMembers', 'getClassList', 'setMemberClasses', 'setFontLevel', 'setMemberRoles', 'requestJoin',
  'listJoinRequests', 'pendingJoins', 'approveJoin', 'rejectJoin', 'getAttendanceStatus', 'setAttendanceUpdated'
]);
// 只讀取、不改資料的功能：可以合併成一次請求
export const READ_FNS = new Set([
  'getMe', 'getAnnouncements', 'getCalendar', 'getCalendarCard', 'myLeaves', 'listLeaves', 'listQuestions', 'getMyStats', 'getMyFeels',
  'getMyMilestones', 'getMilestonesSharedWithMe', 'listShareablePeople', 'listGuide', 'getSharedWithMe', 'getNewcomers', 'discussionEntry',
  'listThreads', 'getThread', 'listMembersForInvite', 'getClassDefs', 'getTodayCheckin', 'myMakeups', 'listMakeups', 'pendingMakeups',
  'myQuestions', 'receivedQuestions', 'getQuestion', 'questionBadge', 'getStreak', 'listMembers', 'getClassList', 'listJoinRequests',
  'pendingJoins', 'getAttendanceStatus'
]);

// ───────── LINE 登入驗證（同一個 token 5 分鐘內不重複問 LINE）─────────
const tokenCache = new Map<string, { who: { uid: string; name: string }; until: number }>();
async function verifyLineToken(d: Deps, idToken: string) {
  if (!idToken) throw new CodeErr('TOKEN', '請重新登入');
  const hit = tokenCache.get(idToken);
  if (hit && hit.until > Date.now()) return hit.who;
  const res = await d.fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: idToken, client_id: LINE_LOGIN_CHANNEL_ID }).toString()
  });
  let j: any = {};
  try { j = await res.json(); } catch (_e) { /* ignore */ }
  if (res.status !== 200 || !j.sub) throw new CodeErr('TOKEN', '登入逾時，請重新登入');
  const who = { uid: j.sub as string, name: (j.name || '') as string };
  const ttl = Math.max(30, Math.min(300, Number(j.exp) - Math.floor(Date.now() / 1000)));
  tokenCache.set(idToken, { who, until: Date.now() + ttl * 1000 });
  if (tokenCache.size > 500) for (const k of tokenCache.keys()) { tokenCache.delete(k); break; }
  return who;
}

// ───────── 接收畫面的呼叫 ─────────
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (o: any, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });

export async function handle(req: Request, d: Deps, waitUntil: (p: Promise<any>) => void): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method === 'GET') return new Response('禪修生活後台運作中', { status: 200, headers: { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' } });
  let out: any;
  let api: Api | null = null;
  try {
    const body = JSON.parse(await req.text());
    // 每天早上的排程：用另一把密碼（Secrets 的 CRON_KEY）叫醒，不走 LINE 登入
    if (body.cron) {
      const key = d.env('CRON_KEY');
      if (!key || body.cron !== key) throw new Error('不支援的操作');
      api = new Api(d, null);
      return json({ ok: true, data: await api.dailyJob() });
    }
    const who = await verifyLineToken(d, body.token);
    api = new Api(d, who);
    if (String(body.fn) === 'batch') {
      const list: any[] = Array.isArray(body.args && body.args[0]) ? body.args[0] : [];
      const a = api;
      const res = await Promise.all(list.map(async c => {
        try {
          const name = String(c[0]);
          if (!READ_FNS.has(name)) throw new Error('不支援的操作');
          const data = await (a as any)[name](...c.slice(1));
          return { ok: true, data: data === undefined ? null : data };
        } catch (err: any) { return { ok: false, error: String((err && err.message) || err) }; }
      }));
      out = { ok: true, data: res };
    } else {
      const name = String(body.fn);
      if (!API_FNS.has(name)) throw new Error('不支援的操作');
      const data = await (api as any)[name](...(Array.isArray(body.args) ? body.args : []));
      out = { ok: true, data: data === undefined ? null : data };
    }
  } catch (err: any) {
    out = { ok: false, error: String((err && err.message) || err), code: (err && err.code) || '' };
  }
  if (api && api.bgTasks.length) waitUntil(Promise.all(api.bgTasks));   // 推播在回應之後才送，不讓人等
  return json(out);
}

// ───────── 正式環境：連到資料庫 ─────────
// 資料庫的「後台金鑰」：新版（SUPABASE_SECRET_KEYS）優先，沒有就用舊版（SUPABASE_SERVICE_ROLE_KEY）
function secretKey(env: Env): string {
  try { const k = JSON.parse(env('SUPABASE_SECRET_KEYS') || '{}'); if (k.default) return k.default; } catch (_e) { /* ignore */ }
  return (env('SUPABASE_SERVICE_ROLE_KEY') || env('DB_SECRET_KEY'))!;
}
async function makeStore(env: Env): Promise<Store> {
  const { createClient } = await import('npm:@supabase/supabase-js@2');
  const sb: any = createClient(env('SUPABASE_URL')!, secretKey(env), { auth: { persistSession: false } });
  const fail = (e: any) => { if (e) throw new Error('資料庫錯誤：' + (e.message || e)); };
  return {
    async select(sheet, ek) {
      const out: Row[] = [];
      for (let from = 0; ; from += 1000) {
        let q = sb.from('app_rows').select('id,data').eq('sheet', sheet);
        if (ek) q = q.eq('ek', ek);
        const { data, error } = await q.order('id').range(from, from + 999);
        fail(error);
        (data || []).forEach((r: any) => out.push(Object.assign({ _row: r.id }, r.data)));
        if (!data || data.length < 1000) break;
      }
      return out;
    },
    async insert(sheet, data) {
      const { data: r, error } = await sb.from('app_rows').insert({ sheet, data }).select('id').single();
      fail(error);
      return r.id;
    },
    async patch(id, p) { const { error } = await sb.rpc('row_patch', { p_id: id, p_patch: p }); fail(error); },
    async remove(id) { const { error } = await sb.from('app_rows').delete().eq('id', id); fail(error); }
  };
}

declare const Deno: any;
declare const EdgeRuntime: any;
if (typeof Deno !== 'undefined' && Deno.serve) {
  const env: Env = (k) => Deno.env.get(k);
  let storeP: Promise<Store> | null = null;
  Deno.serve(async (req: Request) => {
    storeP = storeP || makeStore(env);
    const store = await storeP;
    return handle(req, { store, env, fetch, uuid: () => crypto.randomUUID() }, (p) => {
      if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) EdgeRuntime.waitUntil(p);
    });
  });
}
