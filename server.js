const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;
const TICK_RATE = 30;
const W = 1200, H = 650, GROUND_Y = 560;
const MAX_FIGHTERS = 4;

// 角色設定
const CHARS = {
  miku: { name: '初音未來', color: '#39c5bb', maxHp: 110, speed: 7.5, jump: -16.5, s1Name: '音波砲', s2Name: '蔥劍突進', ultName: '世界第一音符雨' },
  yumeko: { name: '蛇喰夢子', color: '#d9264a', maxHp: 105, speed: 7.2, jump: -16, s1Name: '紅心飛牌', s2Name: '瘋狂輪盤', ultName: '賭上一切骰陣' },
  remilia: { name: '蕾米莉亞', color: '#a8325e', maxHp: 115, speed: 8.0, jump: -17, s1Name: '神槍岡格尼爾', s2Name: '蝙蝠吸血閃', ultName: '紅霧異變' },
  sans: { name: '審判者', color: '#58b4ff', maxHp: 90, speed: 7.8, jump: -16, s1Name: '地刺骨陣', s2Name: '重力摔砸', ultName: '龍骨雷射齊射' },
  samurai: { name: '雷電劍豪', color: '#f5b041', maxHp: 120, speed: 8.2, jump: -16.5, s1Name: '疾風斬', s2Name: '居合瞬步', ultName: '天雷一閃' }
};

// 地圖設定
const MAPS = {
  taiwan: {
    name: '🇹🇼 台灣馬路',
    gravity: 0.9,
    platforms: [{ x: 180, y: 420, w: 220, h: 16 }, { x: 800, y: 420, w: 220, h: 16 }, { x: 480, y: 310, w: 240, h: 16 }]
  },
  nightmarket: {
    name: '🏮 台灣夜市',
    gravity: 0.9,
    platforms: [{ x: 120, y: 430, w: 240, h: 16 }, { x: 480, y: 360, w: 240, h: 16 }, { x: 840, y: 430, w: 240, h: 16 }]
  },
  void: {
    name: '🌌 崩壞異次元',
    gravity: 0.52,
    platforms: [{ x: 220, y: 410, w: 200, h: 16 }, { x: 780, y: 410, w: 200, h: 16 }, { x: 500, y: 260, w: 200, h: 16 }],
    portals: [{ x: 130, y: 490, toX: 1070, toY: 200 }, { x: 1070, y: 490, toX: 130, toY: 200 }]
  },
  dojo: {
    name: '🥋 經典道場',
    gravity: 0.9,
    platforms: [{ x: 250, y: 420, w: 220, h: 16 }, { x: 730, y: 420, w: 220, h: 16 }]
  }
};

// 遊戲全域狀態
let tick = 0;
let gameState = 'lobby'; // lobby, playing, paused, ended
let currentMap = 'taiwan';
let matchTimer = 120 * TICK_RATE;
let suddenDeath = false;
let winnerText = '';

const clients = new Map(); // ws -> { id, baseName, role, fighterId, lastCheer }
const fighters = new Map(); // id -> Fighter
let projectiles = [];
let hazards = []; // 機車、貨車、人孔蓋、臭豆腐毒霧
let items = [];
let tickEvents = []; // 單幀特效通知客戶端

let trafficLight = 'green'; // green, yellow, red
let trafficTimer = 0;
let nextId = 1;

function createFighter({ id, baseName, charId = 'miku', isAI = false, ownerWs = null }) {
  const c = CHARS[charId] || CHARS.miku;
  const idx = fighters.size;
  const spawnX = [220, 980, 450, 750][idx % 4];
  return {
    id,
    baseName,
    name: isAI ? `[AI] ${baseName}` : baseName,
    charId: CHARS[charId] ? charId : 'miku',
    isAI,
    ownerWs,
    x: spawnX, y: 300, vx: 0, vy: 0,
    w: 44, h: 74,
    facing: idx % 2 === 0 ? 1 : -1,
    hp: c.maxHp, maxHp: c.maxHp, sp: 30,
    onGround: false,
    state: 'idle', // idle, move, attack, block, dodge, hitstun, ko
    animTimer: 0,
    comboStep: 0,
    comboWindow: 0,
    comboCount: 0,
    comboDisplayTimer: 0,
    blockStartTick: -999,
    invuln: 0,
    hitstun: 0,
    cd: { light: 0, heavy: 0, s1: 0, s2: 0, ult: 0, dodge: 0, portal: 0 },
    buffs: { star: 0, slow: 0 },
    input: { left: false, right: false, jump: false, block: false },
    aiMem: { actionTimer: 0, strafeDir: 1 },
    kills: 0
  };
}

function resetMatch(startImmediately = false) {
  projectiles = [];
  hazards = [];
  items = [];
  matchTimer = 120 * TICK_RATE;
  suddenDeath = false;
  winnerText = '';
  let i = 0;
  for (const f of fighters.values()) {
    const c = CHARS[f.charId];
    f.x = [220, 980, 450, 750][i % 4];
    f.y = 300; f.vx = 0; f.vy = 0;
    f.facing = i % 2 === 0 ? 1 : -1;
    f.hp = c.maxHp; f.maxHp = c.maxHp; f.sp = 30;
    f.state = 'idle'; f.invuln = 30; f.hitstun = 0;
    f.comboStep = 0; f.comboCount = 0;
    f.cd = { light: 0, heavy: 0, s1: 0, s2: 0, ult: 0, dodge: 0, portal: 0 };
    f.buffs = { star: 0, slow: 0 };
    i++;
  }
  gameState = startImmediately ? 'playing' : 'lobby';
}

function addEvent(type, data) {
  tickEvents.push({ type, ...data });
}

function applyDamage(attacker, target, rawDmg, kbX, kbY, guardBreak = false) {
  if (target.state === 'ko' || target.invuln > 0) return false;
  if (target.buffs.star > 0) {
    addEvent('text', { x: target.x, y: target.y - 20, text: '無敵!', color: '#ffe066' });
    return false;
  }

  const dmgMult = (suddenDeath ? 2 : 1) * (attacker && attacker.hp <= attacker.maxHp * 0.3 ? 1.25 : 1);
  let dmg = Math.round(rawDmg * dmgMult);

  // 檢查防禦與精準彈反 (Perfect Parry)
  if (target.state === 'block' && !guardBreak) {
    if (tick - target.blockStartTick <= 6) { // 200ms 內彈反
      target.sp = Math.min(100, target.sp + 25);
      addEvent('parry', { x: target.x + target.w / 2, y: target.y + target.h / 2 });
      addEvent('text', { x: target.x, y: target.y - 25, text: '彈反 PARRY!', color: '#00f5d4' });
      if (attacker) {
        attacker.hitstun = 25;
        attacker.state = 'hitstun';
        attacker.vx = -Math.sign(kbX || attacker.facing) * 8;
      }
      return false;
    } else {
      dmg = Math.max(1, Math.round(dmg * 0.25));
      target.vx += (kbX || 0) * 0.3;
      target.hp = Math.max(0, target.hp - dmg);
      addEvent('text', { x: target.x, y: target.y - 10, text: `格擋 -${dmg}`, color: '#90e0ef' });
      return true;
    }
  }

  target.hp = Math.max(0, target.hp - dmg);
  target.vx = kbX;
  target.vy = kbY;
  target.hitstun = guardBreak ? 22 : 13;
  target.state = 'hitstun';
  target.sp = Math.min(100, target.sp + 8);

  if (attacker && attacker.id !== target.id) {
    attacker.sp = Math.min(100, attacker.sp + 10);
    attacker.comboCount++;
    attacker.comboDisplayTimer = 60;
  }

  addEvent('hit', { x: target.x + target.w / 2, y: target.y + target.h / 2, dmg, heavy: dmg >= 15 });
  addEvent('text', { x: target.x + 10, y: target.y - 10, text: `-${dmg}`, color: dmg >= 18 ? '#ff4d6d' : '#ffffff' });

  if (target.hp <= 0) {
    target.state = 'ko';
    if (attacker && attacker.id !== target.id) attacker.kills++;
    addEvent('ko', { x: target.x, y: target.y, name: target.name });
  }
  return true;
}

function performAction(f, action) {
  if (gameState !== 'playing' || f.state === 'ko' || f.hitstun > 0) return;

  if (action === 'dodge' && f.cd.dodge <= 0) {
    f.cd.dodge = 28;
    f.invuln = 12;
    f.state = 'dodge';
    f.animTimer = 12;
    f.vx = f.facing * 15;
    addEvent('afterimage', { x: f.x, y: f.y, color: CHARS[f.charId].color });
    return;
  }

  if (action === 'light' && f.cd.light <= 0) {
    // 空中下劈
    if (!f.onGround) {
      f.cd.light = 16;
      f.state = 'attack'; f.animTimer = 12;
      f.vy = Math.max(f.vy, 9);
      meleeHit(f, 75, 11, f.facing * 6, -5, false, '空斬');
      return;
    }
    // 3段連擊
    f.comboStep = f.comboWindow > 0 ? (f.comboStep % 3) + 1 : 1;
    f.comboWindow = 22;
    f.cd.light = f.comboStep === 3 ? 20 : 9;
    f.state = 'attack';
    f.animTimer = f.comboStep === 3 ? 14 : 8;
    f.vx = f.facing * (f.comboStep === 3 ? 9 : 4);
    const dmg = f.comboStep === 3 ? 13 : 6 + f.comboStep;
    const kbY = f.comboStep === 3 ? -12 : -3;
    meleeHit(f, 68 + f.comboStep * 8, dmg, f.facing * (4 + f.comboStep * 2.5), kbY, false, `${f.comboStep}段`);
    return;
  }

  if (action === 'heavy' && f.cd.heavy <= 0) {
    f.cd.heavy = 32;
    f.state = 'attack'; f.animTimer = 16;
    f.vx = f.facing * 7;
    meleeHit(f, 88, 17, f.facing * 13, -9, true, '破防重擊!');
    return;
  }

  if (action === 's1' && f.cd.s1 <= 0 && f.sp >= 20) {
    f.sp -= 20; f.cd.s1 = 38; f.state = 'attack'; f.animTimer = 12;
    const cx = f.x + f.w / 2 + f.facing * 25, cy = f.y + f.h / 2;
    if (f.charId === 'miku') {
      projectiles.push({ x: cx, y: cy, vx: f.facing * 14, vy: 0, r: 18, dmg: 14, ownerId: f.id, color: '#39c5bb', life: 60, pierce: false });
    } else if (f.charId === 'yumeko') {
      [-2, 0, 2].forEach(vy => projectiles.push({ x: cx, y: cy, vx: f.facing * 13, vy, r: 10, dmg: 7, ownerId: f.id, color: '#ff4d6d', life: 50, pierce: false }));
    } else if (f.charId === 'remilia') {
      projectiles.push({ x: cx, y: cy, vx: f.facing * 20, vy: 0, r: 14, dmg: 16, ownerId: f.id, color: '#ff0a54', life: 45, pierce: true });
    } else if (f.charId === 'sans') {
      for (let i = 1; i <= 3; i++) {
        projectiles.push({ x: f.x + f.facing * (70 * i), y: GROUND_Y - 15, vx: 0, vy: -8, r: 16, dmg: 12, ownerId: f.id, color: '#e0fbfc', life: 22, pierce: true });
      }
    } else {
      projectiles.push({ x: cx, y: cy, vx: f.facing * 15, vy: 0, r: 22, dmg: 15, ownerId: f.id, color: '#ffd166', life: 45, pierce: true });
    }
    return;
  }

  if (action === 's2' && f.cd.s2 <= 0 && f.sp >= 30) {
    f.sp -= 30; f.cd.s2 = 65; f.state = 'attack'; f.animTimer = 15;
    if (f.charId === 'miku') {
      f.vx = f.facing * 18; f.invuln = 8;
      meleeHit(f, 110, 16, f.facing * 10, -8, false, '蔥劍突進');
    } else if (f.charId === 'yumeko') {
      const roll = Math.random();
      if (roll > 0.35) {
        f.sp = Math.min(100, f.sp + 35);
        meleeHit(f, 150, 22, f.facing * 12, -10, true, '大吉! 暴擊!');
      } else {
        f.hp = Math.max(1, f.hp - 8);
        f.sp = 100;
        addEvent('text', { x: f.x, y: f.y - 25, text: '凶! 扣血換滿氣!', color: '#ff4d6d' });
      }
    } else if (f.charId === 'remilia') {
      f.x = Math.max(40, Math.min(W - 80, f.x + f.facing * 180));
      f.invuln = 10;
      if (meleeHit(f, 90, 14, f.facing * 6, -6, false, '吸血!')) {
        f.hp = Math.min(f.maxHp, f.hp + 12);
      }
    } else if (f.charId === 'sans') {
      for (const other of fighters.values()) {
        if (other.id !== f.id && other.state !== 'ko' && Math.hypot(other.x - f.x, other.y - f.y) < 320) {
          other.vy = -16;
          setTimeout(() => { if (other.state !== 'ko') { other.vy = 22; applyDamage(f, other, 14, 0, 10, true); } }, 280);
          addEvent('text', { x: other.x, y: other.y - 20, text: '重力操控!', color: '#58b4ff' });
        }
      }
    } else {
      f.x = Math.max(40, Math.min(W - 80, f.x + f.facing * 160));
      f.invuln = 10;
      meleeHit(f, 120, 18, f.facing * 12, -7, true, '居合一閃');
    }
    return;
  }

  if (action === 'ult' && f.cd.ult <= 0 && f.sp >= 100) {
    f.sp = 0; f.cd.ult = 120; f.invuln = 25; f.state = 'attack'; f.animTimer = 25;
    addEvent('ult', { x: f.x, y: f.y, name: CHARS[f.charId].ultName, color: CHARS[f.charId].color });
    if (f.charId === 'miku') {
      for (let i = 0; i < 12; i++) {
        projectiles.push({ x: 80 + i * 95, y: 20, vx: (Math.random() - 0.5) * 3, vy: 8 + Math.random() * 4, r: 15, dmg: 12, ownerId: f.id, color: '#39c5bb', life: 80, pierce: false });
      }
    } else if (f.charId === 'yumeko') {
      for (let i = 0; i < 8; i++) {
        projectiles.push({ x: 100 + Math.random() * 1000, y: 0, vx: 0, vy: 11, r: 22, dmg: 16, ownerId: f.id, color: '#ff2a5f', life: 70, pierce: true });
      }
    } else if (f.charId === 'remilia') {
      for (const other of fighters.values()) {
        if (other.id !== f.id && other.state !== 'ko') {
          if (applyDamage(f, other, 24, Math.sign(other.x - f.x) * 10, -10, true)) {
            f.hp = Math.min(f.maxHp, f.hp + 15);
          }
        }
      }
    } else if (f.charId === 'sans') {
      for (let i = 0; i < 3; i++) {
        projectiles.push({ x: f.x + f.facing * 40, y: f.y - 30 + i * 45, vx: f.facing * 24, vy: 0, r: 22, dmg: 18, ownerId: f.id, color: '#72efdd', life: 50, pierce: true });
      }
    } else {
      for (const other of fighters.values()) {
        if (other.id !== f.id && other.state !== 'ko') {
          applyDamage(f, other, 28, f.facing * 14, -12, true);
        }
      }
    }
  }
}

function meleeHit(f, range, dmg, kbX, kbY, guardBreak, label) {
  let hitAny = false;
  const hitX = f.facing > 0 ? f.x + f.w : f.x - range;
  addEvent('slash', { x: f.facing > 0 ? f.x + f.w : f.x, y: f.y + f.h / 2, dir: f.facing, range, color: CHARS[f.charId].color });
  for (const other of fighters.values()) {
    if (other.id === f.id || other.state === 'ko') continue;
    const overlapX = hitX < other.x + other.w && hitX + range > other.x;
    const overlapY = f.y - 15 < other.y + other.h && f.y + f.h + 15 > other.y;
    if (overlapX && overlapY) {
      if (applyDamage(f, other, dmg, kbX, kbY, guardBreak)) hitAny = true;
    }
  }
  return hitAny;
}

// AI 決策系統
function updateAI(f) {
  if (f.state === 'ko' || f.hitstun > 0) return;
  f.input = { left: false, right: false, jump: false, block: false };

  // 1. 躲避台灣馬路車輛或危險
  for (const hz of hazards) {
    if ((hz.type === 'scooter' || hz.type === 'truck') && Math.abs(hz.x - f.x) < 170 && f.y > GROUND_Y - 120) {
      f.input.jump = true;
    }
  }

  // 2. 找最近活著的敵人
  let target = null, bestDist = 9999;
  for (const other of fighters.values()) {
    if (other.id === f.id || other.state === 'ko') continue;
    const d = Math.hypot(other.x - f.x, other.y - f.y);
    if (d < bestDist) { bestDist = d; target = other; }
  }
  if (!target) return;

  const dx = target.x - f.x;
  const dy = target.y - f.y;
  f.facing = dx >= 0 ? 1 : -1;

  // 滿氣直接放必殺
  if (f.sp >= 100 && bestDist < 500 && Math.random() < 0.08) {
    performAction(f, 'ult');
    return;
  }

  // 對手在攻擊時嘗試彈反或閃避
  if (target.state === 'attack' && bestDist < 120 && Math.random() < 0.25) {
    if (Math.random() < 0.5) {
      f.input.block = true;
      f.blockStartTick = tick;
    } else {
      performAction(f, 'dodge');
    }
    return;
  }

  // 移動追蹤
  if (Math.abs(dx) > 70) {
    if (dx > 0) f.input.right = true; else f.input.left = true;
  }
  if (dy < -80 && f.onGround && Math.random() < 0.08) f.input.jump = true;

  // 連招與技能
  if (bestDist < 85) {
    if (Math.random() < 0.22) performAction(f, 'light');
    else if (Math.random() < 0.05) performAction(f, 'heavy');
    else if (Math.random() < 0.04) performAction(f, 's2');
  } else if (bestDist < 380 && Math.abs(dy) < 60) {
    if (Math.random() < 0.03) performAction(f, 's1');
    else if (Math.random() < 0.02) performAction(f, 's2');
  }
}

// 地圖事件與道具系統
function updateMapEvents() {
  // 隨機道具空投
  if (tick % (currentMap === 'nightmarket' ? 180 : 270) === 0 && items.length < 3) {
    spawnRandomItem();
  }

  if (currentMap === 'taiwan') {
    trafficTimer++;
    if (trafficTimer > 240) {
      trafficTimer = 0;
      trafficLight = trafficLight === 'green' ? 'yellow' : trafficLight === 'yellow' ? 'red' : 'green';
    }
    const spawnRate = suddenDeath ? 75 : (trafficLight === 'green' ? 110 : 220);
    if (tick % spawnRate === 0) {
      const fromLeft = Math.random() < 0.5;
      const isTruck = Math.random() < 0.3;
      const y = GROUND_Y - (isTruck ? 90 : 48);
      hazards.push({
        type: isTruck ? 'truck' : 'scooter',
        x: fromLeft ? -220 : W + 220,
        y, w: isTruck ? 180 : 76, h: isTruck ? 90 : 48,
        vx: (fromLeft ? 1 : -1) * (isTruck ? 13 : 17),
        warn: 35, // 預警幀數
        fromLeft
      });
    }
    // 人孔蓋噴水
    if (tick % 210 === 0) {
      hazards.push({ type: 'manhole', x: 180 + Math.random() * 840, y: GROUND_Y - 10, w: 60, h: 160, warn: 40, life: 45 });
    }
  } else if (currentMap === 'nightmarket') {
    if (tick % 220 === 0) {
      hazards.push({ type: 'stinkyTofu', x: 150 + Math.random() * 900, y: GROUND_Y - 70, w: 120, h: 70, warn: 0, life: 150 });
    }
  }

  // 更新危險物
  for (let i = hazards.length - 1; i >= 0; i--) {
    const hz = hazards[i];
    if (hz.warn > 0) { hz.warn--; continue; }

    if (hz.type === 'scooter' || hz.type === 'truck') {
      hz.x += hz.vx;
      for (const f of fighters.values()) {
        if (f.state !== 'ko' && rectHit(hz, f)) {
          applyDamage(null, f, hz.type === 'truck' ? 22 : 12, hz.vx * 1.1, -13, true);
          addEvent('text', { x: f.x, y: f.y - 30, text: hz.type === 'truck' ? '撞飛!' : '三寶突襲!', color: '#ffbe0b' });
        }
      }
      if (hz.x < -300 || hz.x > W + 300) hazards.splice(i, 1);
    } else if (hz.type === 'manhole') {
      hz.life--;
      for (const f of fighters.values()) {
        if (f.state !== 'ko' && f.x + f.w > hz.x && f.x < hz.x + hz.w && f.y + f.h > GROUND_Y - 150) {
          f.vy = -19;
        }
      }
      if (hz.life <= 0) hazards.splice(i, 1);
    } else if (hz.type === 'stinkyTofu') {
      hz.life--;
      for (const f of fighters.values()) {
        if (f.state !== 'ko' && rectHit(hz, f)) {
          f.buffs.slow = 20;
          if (tick % 20 === 0) f.hp = Math.max(1, f.hp - 2);
        }
      }
      if (hz.life <= 0) hazards.splice(i, 1);
    }
  }
}

function spawnRandomItem() {
  const pool = [
    { type: 'chicken', label: '🍗 雞排' },
    { type: 'drink', label: '🧋 珍奶' },
    { type: 'star', label: '⭐ 無敵星' },
    { type: 'banana', label: '🍌 香蕉皮' }
  ];
  const pick = pool[Math.floor(Math.random() * pool.length)];
  items.push({ ...pick, x: 150 + Math.random() * 900, y: 60, vy: 0, w: 32, h: 32, life: 450 });
}

function rectHit(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

// 主迴圈 30Hz
setInterval(() => {
  tick++;
  tickEvents = [];
  const map = MAPS[currentMap];

  if (gameState === 'playing') {
    if (matchTimer > 0) {
      matchTimer--;
      if (matchTimer === 0) {
        suddenDeath = true;
        addEvent('text', { x: W / 2 - 80, y: 180, text: '🔥 驟死戰！傷害 2 倍！', color: '#ff006e' });
      }
    }

    updateMapEvents();

    // 更新角色
    let alive = [];
    for (const f of fighters.values()) {
      for (const k in f.cd) if (f.cd[k] > 0) f.cd[k]--;
      if (f.invuln > 0) f.invuln--;
      if (f.comboWindow > 0) f.comboWindow--;
      if (f.comboDisplayTimer > 0) { f.comboDisplayTimer--; if (f.comboDisplayTimer === 0) f.comboCount = 0; }
      if (f.buffs.star > 0) f.buffs.star--;
      if (f.buffs.slow > 0) f.buffs.slow--;
      if (f.state !== 'ko') {
        alive.push(f);
        f.sp = Math.min(100, f.sp + (f.hp <= f.maxHp * 0.3 ? 0.35 : 0.18));
      }

      if (f.isAI) updateAI(f);

      if (f.hitstun > 0) {
        f.hitstun--;
        if (f.hitstun === 0 && f.state !== 'ko') f.state = 'idle';
      } else if (f.state !== 'ko') {
        if (f.animTimer > 0) {
          f.animTimer--;
          if (f.animTimer === 0) f.state = 'idle';
        }
        if (f.state !== 'attack' && f.state !== 'dodge') {
          if (f.input.block) {
            if (f.state !== 'block') f.blockStartTick = tick;
            f.state = 'block';
            f.vx *= 0.6;
          } else {
            if (f.state === 'block') f.state = 'idle';
            const spd = CHARS[f.charId].speed * (f.buffs.star > 0 ? 1.35 : 1) * (f.buffs.slow > 0 ? 0.55 : 1);
            if (f.input.left) { f.vx = -spd; f.facing = -1; f.state = 'move'; }
            else if (f.input.right) { f.vx = spd; f.facing = 1; f.state = 'move'; }
            else { f.vx *= 0.72; if (Math.abs(f.vx) < 0.5) { f.vx = 0; f.state = 'idle'; } }
            if (f.input.jump && f.onGround) { f.vy = CHARS[f.charId].jump; f.onGround = false; }
          }
        }
      }

      // 物理與平台碰撞
      const prevBottom = f.y + f.h;
      f.vy += map.gravity;
      f.x += f.vx;
      f.y += f.vy;
      f.onGround = false;

      if (f.y + f.h >= GROUND_Y) {
        f.y = GROUND_Y - f.h; f.vy = 0; f.onGround = true;
      } else if (f.vy >= 0) {
        for (const p of map.platforms) {
          if (f.x + f.w > p.x && f.x < p.x + p.w && prevBottom <= p.y + 8 && f.y + f.h >= p.y) {
            f.y = p.y - f.h; f.vy = 0; f.onGround = true;
          }
        }
      }
      f.x = Math.max(10, Math.min(W - f.w - 10, f.x));

      // 異次元傳送門
      if (map.portals && f.cd.portal <= 0) {
        for (const pt of map.portals) {
          if (Math.hypot(f.x + f.w / 2 - pt.x, f.y + f.h / 2 - pt.y) < 38) {
            f.x = pt.toX; f.y = pt.toY; f.cd.portal = 45;
            addEvent('text', { x: f.x, y: f.y, text: '空間傳送!', color: '#c77dff' });
          }
        }
      }
    }

    // 更新道具
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      it.vy += 0.5; it.y = Math.min(GROUND_Y - it.h, it.y + it.vy);
      it.life--;
      let picked = false;
      for (const f of fighters.values()) {
        if (f.state !== 'ko' && rectHit(it, f)) {
          picked = true;
          if (it.type === 'chicken') { f.hp = Math.min(f.maxHp, f.hp + 25); addEvent('text', { x: f.x, y: f.y - 20, text: '🍗 +25 HP', color: '#80ed99' }); }
          else if (it.type === 'drink') { f.sp = 100; addEvent('text', { x: f.x, y: f.y - 20, text: '🧋 滿氣!', color: '#ffd166' }); }
          else if (it.type === 'star') { f.buffs.star = 150; addEvent('text', { x: f.x, y: f.y - 20, text: '⭐ 無敵霸體!', color: '#ffe066' }); }
          else if (it.type === 'banana') { f.hitstun = 35; f.state = 'hitstun'; f.vy = -10; addEvent('text', { x: f.x, y: f.y - 20, text: '🍌 滑倒!', color: '#ffbe0b' }); }
          break;
        }
      }
      if (picked || it.life <= 0) items.splice(i, 1);
    }

    // 更新飛行道具
    for (let i = projectiles.length - 1; i >= 0; i--) {
      const p = projectiles[i];
      p.x += p.vx; p.y += p.vy; p.life--;
      let remove = p.life <= 0 || p.x < -50 || p.x > W + 50 || p.y > H + 50;
      const owner = fighters.get(p.ownerId);
      for (const f of fighters.values()) {
        if (f.id === p.ownerId || f.state === 'ko') continue;
        if (p.x + p.r > f.x && p.x - p.r < f.x + f.w && p.y + p.r > f.y && p.y - p.r < f.y + f.h) {
          applyDamage(owner, f, p.dmg, Math.sign(p.vx || 1) * 7, -5, false);
          if (!p.pierce) { remove = true; break; }
        }
      }
      if (remove) projectiles.splice(i, 1);
    }

    // 勝負判定 (至少2人參戰時)
    if (fighters.size >= 2 && alive.length <= 1) {
      gameState = 'ended';
      winnerText = alive.length === 1 ? `🏆 勝者：${alive[0].name}` : '🤝 平手！';
    }
  }

  // 廣播狀態
  let spectators = 0;
  for (const c of clients.values()) if (c.role === 'spectator') spectators++;

  const payload = JSON.stringify({
    type: 'state',
    gameState, currentMap, trafficLight, suddenDeath, winnerText,
    timer: Math.ceil(matchTimer / TICK_RATE),
    spectators,
    fighters: [...fighters.values()].map(f => ({
      id: f.id, name: f.name, charId: f.charId, isAI: f.isAI,
      x: Math.round(f.x), y: Math.round(f.y), w: f.w, h: f.h, facing: f.facing,
      hp: f.hp, maxHp: f.maxHp, sp: Math.round(f.sp),
      state: f.state, comboStep: f.comboStep, comboCount: f.comboCount,
      invuln: f.invuln > 0, star: f.buffs.star > 0, awakened: f.hp <= f.maxHp * 0.3 && f.hp > 0
    })),
    projectiles: projectiles.map(p => ({ x: Math.round(p.x), y: Math.round(p.y), r: p.r, color: p.color })),
    hazards: hazards.map(h => ({ type: h.type, x: Math.round(h.x), y: Math.round(h.y), w: h.w, h: h.h, warn: h.warn, fromLeft: h.fromLeft })),
    items: items.map(it => ({ x: Math.round(it.x), y: Math.round(it.y), label: it.label })),
    events: tickEvents
  });

  for (const ws of clients.keys()) {
    if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  }
}, 1000 / TICK_RATE);

function broadcast(obj) {
  const s = JSON.stringify(obj);
  for (const ws of clients.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(s);
}

wss.on('connection', (ws) => {
  const clientId = `P${nextId++}`;
  const client = { id: clientId, baseName: `玩家${nextId - 1}`, role: 'spectator', fighterId: null, lastCheer: 0 };
  clients.set(ws, client);

  // 如果場上還有空位，預設加入參戰
  if (fighters.size < MAX_FIGHTERS) {
    const f = createFighter({ id: clientId, baseName: client.baseName, charId: 'miku', isAI: false, ownerWs: ws });
    fighters.set(clientId, f);
    client.role = 'fighter';
    client.fighterId = clientId;
  }

  ws.send(JSON.stringify({ type: 'init', id: clientId, role: client.role, chars: CHARS, maps: MAPS }));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const f = client.fighterId ? fighters.get(client.fighterId) : null;

    switch (msg.type) {
      case 'input':
        if (f && !f.isAI) f.input = msg.input;
        break;
      case 'action':
        if (f && !f.isAI) performAction(f, msg.action);
        break;
      case 'setProfile':
        if (msg.name) client.baseName = String(msg.name).slice(0, 12);
        if (f) {
          f.baseName = client.baseName;
          f.name = f.isAI ? `[AI] ${f.baseName}` : f.baseName;
          if (msg.charId && CHARS[msg.charId]) {
            f.charId = msg.charId;
            f.maxHp = CHARS[msg.charId].maxHp;
            f.hp = Math.min(f.hp, f.maxHp);
          }
        }
        break;
      case 'toggleAI': {
        const target = msg.targetId ? fighters.get(msg.targetId) : f;
        if (target) {
          target.isAI = !target.isAI;
          target.name = target.isAI ? `[AI] ${target.baseName}` : target.baseName;
          target.input = { left: false, right: false, jump: false, block: false };
        }
        break;
      }
      case 'addAI': {
        if (fighters.size >= MAX_FIGHTERS) return;
        const keys = Object.keys(CHARS);
        const charId = msg.charId && CHARS[msg.charId] ? msg.charId : keys[Math.floor(Math.random() * keys.length)];
        const aiId = `AI_${nextId++}`;
        fighters.set(aiId, createFighter({ id: aiId, baseName: CHARS[charId].name, charId, isAI: true }));
        break;
      }
      case 'removeAI': {
        for (const [id, ft] of fighters.entries()) {
          if (id.startsWith('AI_')) { fighters.delete(id); break; }
        }
        break;
      }
      case 'switchRole':
        if (msg.role === 'spectator' && f) {
          fighters.delete(client.fighterId);
          client.fighterId = null;
          client.role = 'spectator';
        } else if (msg.role === 'fighter' && !f && fighters.size < MAX_FIGHTERS) {
          const nf = createFighter({ id: client.id, baseName: client.baseName, charId: msg.charId || 'miku', isAI: false, ownerWs: ws });
          fighters.set(client.id, nf);
          client.fighterId = client.id;
          client.role = 'fighter';
        }
        ws.send(JSON.stringify({ type: 'roleUpdated', role: client.role }));
        break;
      case 'setMap':
        if (MAPS[msg.mapId]) currentMap = msg.mapId;
        break;
      case 'control':
        if (msg.cmd === 'start') {
          if (gameState === 'paused') gameState = 'playing';
          else resetMatch(true);
        } else if (msg.cmd === 'pause') {
          if (gameState === 'playing') gameState = 'paused';
          else if (gameState === 'paused') gameState = 'playing';
        } else if (msg.cmd === 'reset') {
          resetMatch(false);
        }
        break;
      case 'danmaku':
        if (msg.text) {
          broadcast({ type: 'danmaku', text: `${client.baseName}: ${String(msg.text).slice(0, 40)}` });
        }
        break;
      case 'cheer':
        if (Date.now() - client.lastCheer > 5000 && gameState === 'playing') {
          client.lastCheer = Date.now();
          spawnRandomItem();
          broadcast({ type: 'danmaku', text: `🎉 ${client.baseName} 應援空投了補給品！`, color: '#ffd166' });
        }
        break;
    }
  });

  ws.on('close', () => {
    if (client.fighterId) fighters.delete(client.fighterId);
    clients.delete(ws);
  });
});

server.listen(PORT, () => console.log(`Simple Fighter v2 running on port ${PORT}`));
