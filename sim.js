/* Бой на сервере: берём код игры из index.html и запускаем без экрана.
   Поэтому бойцы, урон и карты онлайн точно такие же, как в обычной игре. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const THREE = require('three');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const gameCode = scripts[scripts.length - 1];

/* пустышка вместо экрана, кнопок и картинок */
function dummy() {
  const store = new Map();
  const fn = function () {};
  return new Proxy(fn, {
    get(_, key) {
      if (key === Symbol.toPrimitive) return () => 0;
      if (key === Symbol.iterator) return function* () {};
      if (key === 'then') return undefined;
      if (!store.has(key)) store.set(key, dummy());
      return store.get(key);
    },
    set(_, key, value) { store.set(key, value); return true; },
    apply() { return dummy(); },
    construct() { return dummy(); }
  });
}
class NoRenderer {
  constructor() { this.domElement = dummy(); this.capabilities = { getMaxAnisotropy: () => 1 }; }
  setPixelRatio() {} setSize() {} render() {} dispose() {} forceContextLoss() {}
}

/* этот кусок выполняется внутри игры */
const API = `
;globalThis.SIM = (() => {
  let ids = 0, events = [];
  const id = o => o._id || (o._id = ++ids);
  const r = v => Math.round(v * 100) / 100;
  endMatch = () => {};  /* победителя определяет сервер */
  function drain() {
    for (const e of fx) {
      if (e.sweep) events.push(['l', fighters.indexOf(e.sweep.f), r(e.sweep.yaw)]);
      else events.push(['r', r(e.m.position.x), r(e.m.position.z), e.r, e.m.material.color.getHex()]);
      scene.remove(e.m);
    }
    for (const f of floats) events.push(['f', r(f.x), r(f.z), r(f.y), f.text, f.color, r(f.t), !!f.big]);
    fx.length = 0; floats.length = 0;
  }
  return {
    start(a, b, map) {
      events = [];
      startNet(B[a] ? a : 'sharmen', B[b] ? b : 'sharmen', map === 'duelWinter' ? 'duelWinter' : 'duel');
      for (const f of fighters) f.remote = { x: 0, z: 0 };
    },
    move(i, x, z) { const f = fighters[i]; if (f && Number.isFinite(x) && Number.isFinite(z)) f.remote = { x, z }; },
    attack(i, yaw, d) {
      if (!Number.isFinite(yaw)) return;
      attack(fighters[i], yaw, Number.isFinite(d) ? d : undefined);
    },
    ult(i, x, z) {
      const f = fighters[i];
      const p = Number.isFinite(x) && Number.isFinite(z) ? { x, z } : null;
      if (!p && (f.type === 'mew' || f.type === 'shuf')) return;
      useUlt(f, p);
    },
    step(dt) { if (state === 'game') { update(dt); drain(); } },
    /* -1 бой идёт, 0 или 1 победил игрок, 2 ничья */
    winner() {
      const [a, b] = fighters;
      if (a.alive && b.alive) return time > 180 ? 2 : -1;
      return a.alive ? 0 : b.alive ? 1 : 2;
    },
    snapshot() {
      const out = {
        f: fighters.map(f => ({
          x: r(f.x), z: r(f.z), yaw: r(f.yaw), hp: Math.ceil(f.hp), alive: f.alive, ammo: r(f.ammo), ult: r(f.ult),
          stun: r(f.stun), fly: r(f.fly), air: r(f.air || 0), flip: r(f.flip || 0), reveal: r(f.reveal), mv: !!f.moving, walk: r(f.walk),
          cast: r(f.cast), punch: r(f.punch), robot: f.robot ? Math.ceil(f.robot.hp) : 0, split: r(f.split),
          grab: f.grab && f.grab.target ? r(f.grab.t) : -1, leap: f.leap ? f.leap.kind : '', popped: r(f.popped || 0), timer: r(timerOf(f))
        })),
        k: kids.filter(k => k.alive).map(k => [id(k), fighters.indexOf(k.owner), k.piece ? 1 : 0, r(k.x), r(k.z), r(k.yaw), Math.ceil(k.hp), k.max, r(k.walk)]),
        s: shots.map(s => [id(s), s.kind, r(s.x), r(s.z), r(s.yaw)]),
        b: bombs.map(c => [id(c), c.gift ? 1 : 0, fighters.indexOf(c.owner), r(c.m.position.x), r(c.m.position.y), r(c.m.position.z), r(c.x), r(c.z)]),
        o: zones.map(z => [id(z), r(z.x), r(z.z), r(z.t)]),
        p: planks.map(q => [id(q), r(q.x), r(q.z), r(q.m.rotation.y)]),
        e: events
      };
      events = [];
      return out;
    }
  };
})();
`;

const script = new vm.Script(gameCode + API, { filename: 'game.js' });

function createSim() {
  const elements = new Map();
  const canvas = () => dummy();
  const sandbox = {
    THREE: Object.assign({}, THREE, { WebGLRenderer: NoRenderer }),
    HEADLESS: true,
    console,
    document: {
      getElementById(i) { if (!elements.has(i)) elements.set(i, dummy()); return elements.get(i); },
      createElement: canvas,
      body: dummy()
    },
    localStorage: { getItem: () => null, setItem() {} },
    location: { protocol: 'file:', host: '' },
    matchMedia: () => ({ matches: false }),
    addEventListener() {}, requestAnimationFrame() {}, setTimeout() {}, setInterval() {}, clearInterval() {},
    performance, innerWidth: 800, innerHeight: 400, devicePixelRatio: 1
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  script.runInContext(sandbox);
  return sandbox.SIM;
}

module.exports = { createSim };
