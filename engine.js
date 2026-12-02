// Texas Hold'em engine. Pure logic, no DOM, no network. Runs on the host only.
export const RANKS = '23456789TJQKA';
export const HAND_NAMES = ['High card', 'Pair', 'Two pair', 'Three of a kind', 'Straight', 'Flush', 'Full house', 'Four of a kind', 'Straight flush'];

function rnd(n) {
  const a = new Uint32Array(1);
  const lim = Math.floor(0x100000000 / n) * n;
  do { crypto.getRandomValues(a); } while (a[0] >= lim);
  return a[0] % n;
}
export function newDeck() {
  const d = [];
  for (const r of RANKS) for (const s of 'shdc') d.push(r + s);
  for (let i = d.length - 1; i > 0; i--) { const j = rnd(i + 1); [d[i], d[j]] = [d[j], d[i]]; }
  return d;
}

function score5(cards) {
  const vals = cards.map(c => RANKS.indexOf(c[0]) + 2).sort((a, b) => b - a);
  const flush = cards.every(c => c[1] === cards[0][1]);
  const uniq = [...new Set(vals)];
  let straightTop = 0;
  if (uniq.length === 5) {
    if (vals[0] - vals[4] === 4) straightTop = vals[0];
    else if (vals.join() === '14,5,4,3,2') straightTop = 5;
  }
  const counts = {};
  vals.forEach(v => counts[v] = (counts[v] || 0) + 1);
  const groups = Object.entries(counts).map(([v, c]) => [c, +v]).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const shape = groups.map(g => g[0]).join('');
  const tb = groups.map(g => g[1]);
  if (straightTop && flush) return [8, straightTop];
  if (shape === '41') return [7, ...tb];
  if (shape === '32') return [6, ...tb];
  if (flush) return [5, ...vals];
  if (straightTop) return [4, straightTop];
  if (shape === '311') return [3, ...tb];
  if (shape === '221') return [2, ...tb];
  if (shape === '2111') return [1, ...tb];
  return [0, ...vals];
}
export function cmp(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] || 0) - (b[i] || 0);
    if (d) return d;
  }
  return 0;
}
export function bestHand(cards) {
  let best = null;
  const n = cards.length;
  for (let a = 0; a < n - 4; a++) for (let b = a + 1; b < n - 3; b++) for (let c = b + 1; c < n - 2; c++)
    for (let d = c + 1; d < n - 1; d++) for (let e = d + 1; e < n; e++) {
      const s = score5([cards[a], cards[b], cards[c], cards[d], cards[e]]);
      if (!best || cmp(s, best.score) > 0) best = { score: s, cards: [cards[a], cards[b], cards[c], cards[d], cards[e]] };
    }
  best.name = best.score[0] === 8 && best.score[1] === 14 ? 'Royal flush' : HAND_NAMES[best.score[0]];
  return best;
}

export class Game {
  constructor(s) {
    Object.assign(this, {
      players: [], dealer: -1, phase: 'lobby', board: [], deck: [], currentBet: 0, minRaise: 20,
      toAct: -1, handNo: 0, sb: 10, bb: 20, startStack: 1000, log: [], results: null, chat: [],
      lastRaiser: -1, reveal: false,
    }, s || {});
  }
  toJSON() { const o = { ...this }; return o; }
  say(m) { this.log.push(m); if (this.log.length > 80) this.log.shift(); }
  byId(id) { return this.players.find(p => p.id === id); }
  idx(id) { return this.players.findIndex(p => p.id === id); }
  inHandPlayers() { return this.players.filter(p => p.inHand && !p.folded); }
  pot() { return this.players.reduce((s, p) => s + p.total, 0); }
  canAct(p) { return p.inHand && !p.folded && !p.allIn; }

  addPlayer(id, name) {
    const p = { id, name: name.slice(0, 14) || 'Player', chips: this.startStack, bet: 0, total: 0, folded: true, allIn: false, acted: false, inHand: false, hole: [], connected: true, left: false, rebuys: 0, lastAct: '', handName: '' };
    this.players.push(p);
    this.say(`${p.name} joined the table`);
    return p;
  }
  removePlayer(id) {
    const i = this.idx(id); if (i < 0) return;
    const p = this.players[i];
    if (p.inHand && this.phase !== 'lobby' && this.phase !== 'showdown') {
      p.left = true; p.connected = false;
      if (!p.folded) { if (this.toAct === i) this.act(id, 'fold'); else { p.folded = true; this.say(`${p.name} left and folded`); this.advance(); } }
    } else {
      this.players.splice(i, 1);
      if (this.dealer >= i) this.dealer--;
      if (this.toAct > i) this.toAct--;
    }
    this.say(`${p.name} left the table`);
  }
  rebuy(id) {
    const p = this.byId(id); if (!p) return false;
    if (p.chips > 0 && p.inHand && !p.folded && this.phase !== 'showdown' && this.phase !== 'lobby') return false;
    if (p.inHand && !p.folded && this.phase !== 'showdown' && this.phase !== 'lobby') return false;
    p.chips += this.startStack; p.rebuys++;
    this.say(`${p.name} bought in for ${this.startStack}`);
    return true;
  }

  nextIdx(from, pred) {
    const n = this.players.length;
    for (let k = 1; k <= n; k++) { const i = (from + k) % n; if (pred(this.players[i])) return i; }
    return -1;
  }
  post(i, amt) {
    const p = this.players[i]; const a = Math.min(amt, p.chips);
    p.chips -= a; p.bet += a; p.total += a; if (p.chips === 0) p.allIn = true;
    return a;
  }

  startHand() {
    this.players = this.players.filter(p => !p.left);
    if (this.dealer >= this.players.length) this.dealer = -1;
    const elig = this.players.filter(p => p.chips > 0 && p.connected);
    if (elig.length < 2) { this.phase = 'lobby'; this.results = null; this.say('Waiting for at least 2 players with chips'); return false; }
    this.handNo++;
    this.deck = newDeck(); this.board = []; this.results = null; this.reveal = false;
    for (const p of this.players) {
      const ok = p.chips > 0 && p.connected;
      Object.assign(p, { hole: [], bet: 0, total: 0, folded: !ok, inHand: ok, allIn: false, acted: false, lastAct: '', handName: '' });
    }
    this.dealer = this.nextIdx(this.dealer, p => p.inHand);
    const headsUp = elig.length === 2;
    const sbI = headsUp ? this.dealer : this.nextIdx(this.dealer, p => p.inHand);
    const bbI = this.nextIdx(sbI, p => p.inHand);
    this.post(sbI, this.sb); this.post(bbI, this.bb);
    this.players[sbI].lastAct = 'SB'; this.players[bbI].lastAct = 'BB';
    for (let r = 0; r < 2; r++) {
      let i = this.dealer;
      for (let k = 0; k < this.players.length; k++) { i = this.nextIdx(i, p => p.inHand); this.players[i].hole.push(this.deck.pop()); if (k === elig.length - 1) break; }
    }
    this.phase = 'preflop';
    this.currentBet = Math.max(this.players[sbI].bet, this.players[bbI].bet, this.bb);
    this.minRaise = this.bb;
    this.say(`--- Hand #${this.handNo}. Dealer: ${this.players[this.dealer].name}. Blinds ${this.sb}/${this.bb} ---`);
    this.toAct = this.nextIdx(bbI, p => this.canAct(p));
    if (this.toAct < 0 || this.players.filter(p => this.canAct(p)).length === 0) { this.advance(); return true; }
    this.advance();
    return true;
  }

  legal(id) {
    const i = this.idx(id); const p = this.players[i];
    if (!p || i !== this.toAct || !this.canAct(p)) return null;
    const toCall = Math.min(this.currentBet - p.bet, p.chips);
    const maxTo = p.bet + p.chips;
    const minTo = Math.min(maxTo, this.currentBet + this.minRaise);
    return { toCall, minTo, maxTo, canRaise: maxTo > this.currentBet && this.players.some(q => q !== p && this.canAct(q)) };
  }

  act(id, type, amt) {
    const i = this.idx(id); const p = this.players[i];
    const L = this.legal(id); if (!L) return 'Not your turn';
    if (type === 'fold') { p.folded = true; p.lastAct = 'Fold'; this.say(`${p.name} folds`); }
    else if (type === 'check') {
      if (L.toCall > 0) return 'Cannot check';
      p.acted = true; p.lastAct = 'Check'; this.say(`${p.name} checks`);
    } else if (type === 'call') {
      if (L.toCall === 0) { p.acted = true; p.lastAct = 'Check'; this.say(`${p.name} checks`); }
      else { this.post(i, L.toCall); p.acted = true; p.lastAct = p.allIn ? 'All in' : 'Call'; this.say(`${p.name} ${p.allIn ? 'calls all in' : 'calls'} ${L.toCall}`); }
    } else if (type === 'raise') {
      if (!L.canRaise) return 'Cannot raise';
      let to = Math.floor(+amt); if (!isFinite(to)) return 'Bad amount';
      if (to >= L.maxTo) to = L.maxTo;
      else if (to < L.minTo) return `Minimum raise is to ${L.minTo}`;
      const size = to - this.currentBet;
      const verb = this.currentBet === 0 ? 'bets' : 'raises to';
      this.post(i, to - p.bet);
      if (size >= this.minRaise) { this.minRaise = size; for (const q of this.players) if (q !== p) q.acted = false; }
      else if (to > this.currentBet) { /* short all in: does not reopen */ }
      this.currentBet = Math.max(this.currentBet, p.bet);
      p.acted = true; p.lastAct = p.allIn ? 'All in' : (verb === 'bets' ? 'Bet' : 'Raise');
      this.say(`${p.name} ${p.allIn ? 'goes all in for' : verb} ${p.bet}`);
    } else return 'Unknown action';
    this.advance(i);
    return null;
  }

  roundDone() {
    const live = this.inHandPlayers().filter(p => !p.allIn);
    if (live.length === 0) return true;
    if (live.length === 1 && live[0].bet >= this.currentBet) return true;
    return live.every(p => p.acted && p.bet === this.currentBet);
  }

  advance(from) {
    for (let guard = 0; guard < 10; guard++) {
      const cont = this.inHandPlayers();
      if (cont.length === 1) return this.awardUncontested(cont[0]);
      if (!this.roundDone()) {
        const start = from !== undefined ? from : this.toAct;
        this.toAct = this.nextIdx(start, p => this.canAct(p) && (!p.acted || p.bet < this.currentBet));
        if (this.toAct >= 0) return;
      }
      // street over
      for (const p of this.players) { p.bet = 0; p.acted = false; if (p.lastAct !== 'Fold' && p.lastAct !== 'All in') p.lastAct = ''; }
      this.currentBet = 0; this.minRaise = this.bb; from = undefined;
      if (this.phase === 'river') return this.showdown();
      const order = { preflop: 'flop', flop: 'turn', turn: 'river' };
      this.phase = order[this.phase];
      this.deck.pop();
      const n = this.phase === 'flop' ? 3 : 1;
      for (let k = 0; k < n; k++) this.board.push(this.deck.pop());
      this.say(`${this.phase.toUpperCase()}: ${this.board.join(' ')}`);
      if (this.players.filter(p => this.canAct(p)).length >= 2) {
        this.toAct = this.nextIdx(this.dealer, p => this.canAct(p));
        return;
      }
    }
  }

  awardUncontested(w) {
    const pot = this.pot();
    w.chips += pot;
    this.say(`${w.name} wins ${pot}`);
    this.results = { pots: [{ amount: pot, winners: [w.id], hand: '' }], showdown: false };
    this.finish();
  }

  showdown() {
    const cont = this.inHandPlayers();
    for (const p of cont) { const h = bestHand([...p.hole, ...this.board]); p.score = h.score; p.handName = h.name; p.best = h.cards; }
    const levels = [...new Set(cont.map(p => p.total))].sort((a, b) => a - b);
    const pots = []; let prev = 0;
    for (const lv of levels) {
      let amount = 0;
      for (const q of this.players) amount += Math.max(0, Math.min(q.total, lv) - Math.min(q.total, prev));
      const elig = cont.filter(p => p.total >= lv);
      prev = lv;
      if (amount <= 0) continue;
      let top = elig[0].score; elig.forEach(p => { if (cmp(p.score, top) > 0) top = p.score; });
      const ws = elig.filter(p => cmp(p.score, top) === 0);
      const share = Math.floor(amount / ws.length); let rem = amount - share * ws.length;
      const order = []; let i = this.dealer;
      for (let k = 0; k < this.players.length; k++) { i = (i + 1) % this.players.length; if (ws.includes(this.players[i])) order.push(this.players[i]); }
      for (const w of order) { w.chips += share + (rem > 0 ? 1 : 0); if (rem > 0) rem--; }
      pots.push({ amount, winners: ws.map(w => w.id), hand: ws[0].handName, best: ws[0].best });
      this.say(`${ws.map(w => w.name).join(' & ')} win${ws.length > 1 ? '' : 's'} ${amount} with ${ws[0].handName}`);
    }
    this.reveal = true;
    this.results = { pots, showdown: true };
    this.finish();
  }

  finish() {
    this.phase = 'showdown'; this.toAct = -1;
    for (const p of this.players) { p.bet = 0; p.score = undefined; }
  }

  view(id) {
    const showAll = this.phase === 'showdown' && this.reveal;
    return {
      players: this.players.map(p => ({
        id: p.id, name: p.name, chips: p.chips, bet: p.bet, total: p.total, folded: p.folded, allIn: p.allIn, inHand: p.inHand,
        connected: p.connected, lastAct: p.lastAct, handName: showAll && p.inHand && !p.folded ? p.handName : '',
        hole: p.id === id ? p.hole : (showAll && p.inHand && !p.folded ? p.hole : (p.hole.length ? ['??', '??'] : [])),
        best: showAll && !p.folded ? p.best : undefined, rebuys: p.rebuys,
      })),
      dealer: this.dealer, phase: this.phase, board: this.board, pot: this.pot(), currentBet: this.currentBet, minRaise: this.minRaise,
      toAct: this.toAct, handNo: this.handNo, sb: this.sb, bb: this.bb, startStack: this.startStack, results: this.results,
      log: this.log.slice(-40), chat: this.chat.slice(-40), legal: this.legal(id), me: id,
    };
  }
      }
