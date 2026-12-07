const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// 遊戲場地與物理常數
const WIDTH = 1000, HEIGHT = 500, GROUND_Y = 430;
const PLAYER_W = 42, PLAYER_H = 68;
const GRAVITY = 0.85, JUMP_FORCE = -15.5;
const TICK_RATE = 30;

// 5 位角色基礎數值設定
const CHARS = {
  miku:    { name: '初音未來', maxHp: 100, speed: 6.5, dashCd: 36, color: '#39c5bb', s1Cost: 25, s2Cost: 60 },
  yumeko:  { name: '蛇喰夢子', maxHp: 95,  speed: 6.3, dashCd: 36, color: '#e53935', s1Cost: 25, s2Cost: 60 },
  remilia: { name: '蕾米莉亞', maxHp: 95,  speed: 7.4, dashCd: 30, color: '#d81b60', s1Cost: 25, s2Cost: 60 },
  sans:    { name: 'Sans',     maxHp: 80,  speed: 6.8, dashCd: 20, color: '#4fc3f7', s1Cost: 25, s2Cost: 60 },
  tanjiro: { name: '竈門炭治郎', maxHp: 115, speed: 6.4, dashCd: 38, color: '#2e7d32', s1Cost: 25, s2Cost: 60 }
};

let gameState = 'LOBBY'; // LOBBY | PLAYING | PAUSED | ROUND_OVER
let pausedBy = '';
let roundTimer = 99;
let tickCounter = 0;
let winnerTeam = null;

const players = {};
let projectiles = [];
let effects = []; // 單幀廣播特效（傷害數字、震動、音效觸發）

function broadcast(data) {
  const str = JSON.stringify(data);
  wss.clients.forEach((c) => {
    if (c.readyState === WebSocket.OPEN) c.send(str);
  });
}

function addEffect(fx) {
  effects.push(fx);
}

function resetMatch() {
  projectiles = [];
  roundTimer = 99;
  tickCounter = 0;
  winnerTeam = null;
  let leftCount = 0, rightCount = 0;

  for (const id in players) {
    const p = players[id];
    const spec = CHARS[p.char] || CHARS.miku;
    p.maxHp = spec.maxHp;
    p.hp = spec.maxHp;
    p.mp = 30; // 開局給 30 氣
    p.vx = 0;
    p.vy = 0;
    p.jumpsLeft = 2;
    p.attackTimer = 0;
    p.attackCd = 0;
    p.dashTimer = 0;
    p.dashCd = 0;
    p.invulnTimer = 0;
    p.hitstunTimer = 0;
    p.guardTimer = 0;
    p.s1Cd = 0;
    p.s2Cd = 0;
    p.combo = 0;
    p.comboTimer = 0;
    p.state = 'idle';

    if (p.team === 'left') {
      p.x = 180 + leftCount * 70;
      p.facing = 1;
      leftCount++;
    } else {
      p.x = WIDTH - 220 - rightCount * 70;
      p.facing = -1;
      rightCount++;
    }
    p.y = GROUND_Y - PLAYER_H;
  }
  gameState = 'PLAYING';
  addEffect({ type: 'sound', name: 'start' });
}

function applyDamage(attacker, target, dmg, knockX, knockY, label = '') {
  if (!target || target.hp <= 0 || target.invulnTimer > 0) return false;
  if (attacker && attacker.team === target.team) return false;

  // 檢查防禦與精準彈反 (Parry: 按下防禦前 6 幀內受擊)
  const isFacingAttacker = attacker ? (target.facing === (attacker.x > target.x ? 1 : -1)) : true;
  if (target.inputs.guard && isFacingAttacker && target.hitstunTimer <= 0) {
    if (target.guardTimer <= 6) {
      // PARRY 成功！
      target.mp = Math.min(100, target.mp + 20);
      target.invulnTimer = 10;
      addEffect({ type: 'text', x: target.x + 20, y: target.y - 10, text: 'PARRY!', color: '#ffd740' });
      addEffect({ type: 'sound', name: 'parry' });
      return false;
    } else {
      // 一般防禦：減傷 80%
      const chip = Math.max(1, Math.round(dmg * 0.2));
      target.hp = Math.max(0, target.hp - chip);
      target.vx = knockX * 0.35;
      target.mp = Math.min(100, target.mp + 5);
      addEffect({ type: 'text', x: target.x + 20, y: target.y - 10, text: `BLOCK -${chip}`, color: '#90caf9' });
      addEffect({ type: 'sound', name: 'block' });
      return true;
    }
  }

  // 正常命中
  target.hp = Math.max(0, target.hp - dmg);
  target.vx = knockX;
  target.vy = knockY;
  target.hitstunTimer = 10;
  target.mp = Math.min(100, target.mp + 8);

  if (attacker) {
    attacker.mp = Math.min(100, attacker.mp + 10);
    attacker.combo++;
    attacker.comboTimer = 75;
  }

  addEffect({
    type: 'hit',
    x: target.x + PLAYER_W / 2,
    y: target.y + PLAYER_H / 2,
    color: attacker ? CHARS[attacker.char].color : '#ffffff',
    shake: dmg >= 20 ? 12 : 5
  });
  addEffect({
    type: 'text',
    x: target.x + 20,
    y: target.y - 10,
    text: label ? `${label} -${dmg}` : `-${dmg}`,
    color: dmg >= 20 ? '#ffeb3b' : '#ff5252'
  });
  addEffect({ type: 'sound', name: dmg >= 20 ? 'heavy' : 'hit' });

  if (target.hp <= 0) {
    addEffect({ type: 'sound', name: 'ko' });
  }
  return true;
}

wss.on('connection', (ws) => {
  if (Object.keys(players).length >= 4) {
    ws.send(JSON.stringify({ type: 'full' }));
    ws.close();
    return;
  }

  const id = Math.random().toString(36).substring(2, 7);
  const existing = Object.values(players);
  const leftCnt = existing.filter(p => p.team === 'left').length;
  const rightCnt = existing.filter(p => p.team === 'right').length;

  players[id] = {
    id,
    joined: false,
    name: `玩家_${id.slice(0, 3)}`,
    char: 'miku',
    team: leftCnt <= rightCnt ? 'left' : 'right',
    x: 200, y: GROUND_Y - PLAYER_H, vx: 0, vy: 0,
    hp: 100, maxHp: 100, mp: 30, facing: 1,
    jumpsLeft: 2, prevUp: false,
    attackTimer: 0, attackCd: 0,
    dashTimer: 0, dashCd: 0,
    invulnTimer: 0, hitstunTimer: 0, guardTimer: 0,
    s1Cd: 0, s2Cd: 0,
    combo: 0, comboTimer: 0,
    state: 'idle',
    inputs: { left: false, right: false, up: false, attack: false, guard: false, dash: false, s1: false, s2: false }
  };

  ws.send(JSON.stringify({ type: 'init', id, chars: CHARS }));

  ws.on('message', (msg) => {
    try {
      const data = JSON.parse(msg);
      const p = players[id];
      if (!p) return;

      if (data.type === 'join') {
        p.name = (data.name || '').trim().slice(0, 12) || p.name;
        p.char = CHARS[data.char] ? data.char : 'miku';
        p.team = data.team === 'right' ? 'right' : 'left';
        p.joined = true;
      } else if (data.type === 'updateLobby' && gameState === 'LOBBY') {
        if (CHARS[data.char]) p.char = data.char;
        if (data.team === 'left' || data.team === 'right') p.team = data.team;
        if (data.name) p.name = data.name.trim().slice(0, 12);
      } else if (data.type === 'startMatch' && (gameState === 'LOBBY' || gameState === 'ROUND_OVER')) {
        const joinedPlayers = Object.values(players).filter(pl => pl.joined);
        if (joinedPlayers.length >= 1) resetMatch();
      } else if (data.type === 'togglePause') {
        if (gameState === 'PLAYING') {
          gameState = 'PAUSED';
          pausedBy = p.name;
        } else if (gameState === 'PAUSED') {
          gameState = 'PLAYING';
          pausedBy = '';
        }
      } else if (data.type === 'backToLobby') {
        gameState = 'LOBBY';
        projectiles = [];
        pausedBy = '';
      } else if (data.type === 'input') {
        p.inputs = data.inputs;
      } else if (data.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', time: data.time }));
      }
    } catch (e) {}
  });

  ws.on('close', () => {
    delete players[id];
    if (Object.keys(players).length === 0) {
      gameState = 'LOBBY';
      projectiles = [];
    }
  });
});

// 主遊戲邏輯迴圈 (30Hz)
setInterval(() => {
  effects = [];

  if (gameState === 'PLAYING') {
    tickCounter++;
    if (tickCounter % TICK_RATE === 0 && roundTimer > 0) {
      roundTimer--;
    }

    const activePlayers = Object.values(players).filter(p => p.joined);

    // 更新玩家狀態
    for (const p of activePlayers) {
      const spec = CHARS[p.char] || CHARS.miku;

      // 冷卻遞減
      if (p.attackTimer > 0) p.attackTimer--;
      if (p.attackCd > 0) p.attackCd--;
      if (p.dashTimer > 0) p.dashTimer--;
      if (p.dashCd > 0) p.dashCd--;
      if (p.invulnTimer > 0) p.invulnTimer--;
      if (p.hitstunTimer > 0) p.hitstunTimer--;
      if (p.s1Cd > 0) p.s1Cd--;
      if (p.s2Cd > 0) p.s2Cd--;
      if (p.comboTimer > 0) {
        p.comboTimer--;
        if (p.comboTimer === 0) p.combo = 0;
      }

      // 自然回氣
      if (p.hp > 0 && tickCounter % 6 === 0) {
        p.mp = Math.min(100, p.mp + 1);
      }

      if (p.hp <= 0) {
        p.state = 'ko';
        p.vy += GRAVITY;
        p.y = Math.min(GROUND_Y - PLAYER_H, p.y + p.vy);
        continue;
      }

      const onGround = p.y >= GROUND_Y - PLAYER_H;
      if (onGround) p.jumpsLeft = 2;

      // 硬直中無法主動操作
      if (p.hitstunTimer > 0) {
        p.state = 'hurt';
        p.vx *= 0.85;
      } else if (p.dashTimer > 0) {
        p.state = 'dash';
      } else {
        // 防禦判定
        if (p.inputs.guard && onGround) {
          p.guardTimer++;
          p.vx *= 0.5;
          p.state = 'guard';
        } else {
          p.guardTimer = 0;
          // 左右移動
          p.vx = 0;
          if (p.inputs.left) { p.vx = -spec.speed; p.facing = -1; }
          if (p.inputs.right) { p.vx = spec.speed; p.facing = 1; }
          p.state = p.vx !== 0 ? 'run' : 'idle';

          // 二段跳躍（偵測剛按下）
          if (p.inputs.up && !p.prevUp && p.jumpsLeft > 0) {
            p.vy = JUMP_FORCE;
            p.jumpsLeft--;
            addEffect({ type: 'sound', name: 'jump' });
          }

          // 閃避衝刺 (L / Shift)
          if (p.inputs.dash && p.dashCd === 0) {
            p.dashTimer = 8;
            p.invulnTimer = 10; // 無敵幀
            p.dashCd = spec.dashCd;
            p.vx = p.facing * 18;
            p.vy = 0;
            p.state = 'dash';
            addEffect({ type: 'sound', name: 'dash' });
          }

          // 普攻 (J)
          if (p.inputs.attack && p.attackCd === 0) {
            p.attackTimer = 8;
            p.attackCd = p.char === 'remilia' ? 12 : 15;
            p.state = 'attack';
            addEffect({ type: 'sound', name: 'swing' });

            if (p.char === 'yumeko') {
              // 夢子普攻：快速飛牌
              projectiles.push({
                ownerId: p.id, team: p.team, kind: 'card',
                x: p.x + (p.facing === 1 ? PLAYER_W : -20), y: p.y + 22,
                vx: p.facing * 16, vy: 0, w: 22, h: 12, dmg: 8, life: 28,
                color: '#ff1744', pierce: false, knockX: p.facing * 6, knockY: -3
              });
            } else if (p.char === 'sans') {
              // Sans 普攻：前方地刺骨頭
              projectiles.push({
                ownerId: p.id, team: p.team, kind: 'bone_spike',
                x: p.x + (p.facing === 1 ? PLAYER_W + 15 : -55), y: GROUND_Y - 58,
                vx: 0, vy: 0, w: 40, h: 58, dmg: 10, life: 10,
                color: '#ffffff', pierce: true, hitIds: [], knockX: p.facing * 5, knockY: -7
              });
            } else {
              // 近戰判定 (初音/蕾米/炭治郎)
              const range = p.char === 'tanjiro' ? 68 : 54;
              const dmg = p.char === 'tanjiro' ? 12 : 10;
              const hitX = p.facing === 1 ? p.x + PLAYER_W - 5 : p.x - range + 5;
              for (const t of activePlayers) {
                if (t.id === p.id || t.team === p.team) continue;
                if (hitX < t.x + PLAYER_W && hitX + range > t.x &&
                    p.y - 5 < t.y + PLAYER_H && p.y + PLAYER_H > t.y) {
                  applyDamage(p, t, dmg, p.facing * 8, -5);
                }
              }
            }
          }

          // 技能 1 (U) - 消耗 25 MP
          if (p.inputs.s1 && p.s1Cd === 0 && p.mp >= spec.s1Cost) {
            p.mp -= spec.s1Cost;
            p.s1Cd = 30;
            p.attackTimer = 12;
            p.state = 'skill';
            addEffect({ type: 'sound', name: 'skill' });

            if (p.char === 'miku') {
              // 初音：三連擴散音符波
              [-2.2, 0, 2.2].forEach(vy => {
                projectiles.push({
                  ownerId: p.id, team: p.team, kind: 'note',
                  x: p.x + (p.facing === 1 ? PLAYER_W : -20), y: p.y + 24,
                  vx: p.facing * 13, vy, w: 22, h: 22, dmg: 9, life: 45,
                  color: '#00e5ff', pierce: false, knockX: p.facing * 7, knockY: -4
                });
              });
            } else if (p.char === 'yumeko') {
              // 夢子：命運骰子 (隨機 1~6 點，最高 30 傷！)
              const roll = Math.floor(Math.random() * 6) + 1;
              projectiles.push({
                ownerId: p.id, team: p.team, kind: 'dice', roll,
                x: p.x + (p.facing === 1 ? PLAYER_W : -26), y: p.y + 18,
                vx: p.facing * 12, vy: -4, gravity: 0.25, w: 28, h: 28,
                dmg: roll * 5, life: 55, color: '#ffffff', pierce: false,
                knockX: p.facing * (5 + roll * 2), knockY: -7, label: `🎲${roll}點!`
              });
            } else if (p.char === 'remilia') {
              // 蕾米：血蝠無敵突襲
              p.dashTimer = 12;
              p.invulnTimer = 14;
              p.vx = p.facing * 20;
              projectiles.push({
                ownerId: p.id, team: p.team, kind: 'bat_rush',
                x: p.x, y: p.y + 10, vx: p.facing * 20, vy: 0,
                w: 58, h: 50, dmg: 16, life: 12, color: '#ff1744',
                pierce: true, hitIds: [], knockX: p.facing * 12, knockY: -7
              });
            } else if (p.char === 'sans') {
              // Sans：藍骨重力波
              projectiles.push({
                ownerId: p.id, team: p.team, kind: 'blue_bone',
                x: p.x + (p.facing === 1 ? PLAYER_W : -24), y: p.y + 16,
                vx: p.facing * 14, vy: 0, w: 24, h: 42, dmg: 14, life: 45,
                color: '#00b0ff', pierce: false, knockX: p.facing * 4, knockY: 12, label: 'BLUE!'
              });
            } else if (p.char === 'tanjiro') {
              // 炭治郎：水之呼吸・水車
              p.vx = p.facing * 14;
              p.vy = -6;
              projectiles.push({
                ownerId: p.id, team: p.team, kind: 'water_wheel',
                x: p.x + (p.facing === 1 ? 10 : -30), y: p.y,
                vx: p.facing * 14, vy: 0, w: 66, h: 66, dmg: 18, life: 16,
                color: '#29b6f6', pierce: true, hitIds: [], knockX: p.facing * 12, knockY: -9
              });
            }
          }

          // 必殺技 (I) - 消耗 60 MP
          if (p.inputs.s2 && p.s2Cd === 0 && p.mp >= spec.s2Cost) {
            p.mp -= spec.s2Cost;
            p.s2Cd = 60;
            p.attackTimer = 18;
            p.invulnTimer = 12;
            p.state = 'ult';
            addEffect({ type: 'sound', name: 'ult' });
            addEffect({ type: 'ult_flash', x: p.x + 20, y: p.y + 30, color: spec.color, name: spec.name });

            if (p.char === 'miku') {
              // 初音：貫穿全場聲波光束
              const bx = p.facing === 1 ? p.x + PLAYER_W : 0;
              const bw = p.facing === 1 ? WIDTH - bx : p.x;
              projectiles.push({
                ownerId: p.id, team: p.team, kind: 'miku_beam',
                x: bx, y: p.y + 8, vx: 0, vy: 0, w: bw, h: 52,
                dmg: 28, life: 18, color: '#00e5ff', pierce: true, hitIds: [],
                knockX: p.facing * 18, knockY: -10, label: 'SONIC DIVA!'
              });
            } else if (p.char === 'yumeko') {
              // 夢子：狂賭之淵 7 連扇形必殺牌
              for (let i = -3; i <= 3; i++) {
                projectiles.push({
                  ownerId: p.id, team: p.team, kind: 'ult_card',
                  x: p.x + (p.facing === 1 ? PLAYER_W : -20), y: p.y + 20,
                  vx: p.facing * 17, vy: i * 1.8, w: 26, h: 16, dmg: 12, life: 45,
                  color: '#d50000', pierce: false, knockX: p.facing * 10, knockY: -6, label: 'ALL-IN!'
                });
              }
            } else if (p.char === 'remilia') {
              // 蕾米：神槍「岡格尼爾」
              p.vy = -8;
              projectiles.push({
                ownerId: p.id, team: p.team, kind: 'gungnir',
                x: p.x + (p.facing === 1 ? PLAYER_W : -110), y: p.y + 12,
                vx: p.facing * 26, vy: 0, w: 120, h: 28, dmg: 32, life: 40,
                color: '#ff1744', pierce: true, hitIds: [],
                knockX: p.facing * 22, knockY: -11, label: 'GUNGNIR!'
              });
            } else if (p.char === 'sans') {
              // Sans：Gaster Blaster 巨型雷射
              const bx = p.facing === 1 ? p.x + PLAYER_W + 30 : 0;
              const bw = p.facing === 1 ? WIDTH - bx : Math.max(0, p.x - 30);
              projectiles.push({
                ownerId: p.id, team: p.team, kind: 'gaster_beam',
                x: bx, y: p.y + 4, vx: 0, vy: 0, w: bw, h: 60,
                dmg: 30, life: 22, color: '#e1f5fe', pierce: true, hitIds: [],
                knockX: p.facing * 16, knockY: -9, label: 'BAD TIME!'
              });
            } else if (p.char === 'tanjiro') {
              // 炭治郎：火之神神樂・圓舞
              p.vx = p.facing * 18;
              projectiles.push({
                ownerId: p.id, team: p.team, kind: 'hinokami',
                x: p.x + (p.facing === 1 ? 0 : -100), y: p.y - 24,
                vx: p.facing * 16, vy: 0, w: 140, h: 96, dmg: 32, life: 18,
                color: '#ff6d00', pierce: true, hitIds: [],
                knockX: p.facing * 18, knockY: -12, label: '火之神神樂!'
              });
            }
          }
        }
      }

      p.prevUp = p.inputs.up;

      // 物理更新
      if (p.dashTimer === 0) p.vy += GRAVITY;
      p.x += p.vx;
      p.y += p.vy;

      if (p.x < 10) p.x = 10;
      if (p.x > WIDTH - PLAYER_W - 10) p.x = WIDTH - PLAYER_W - 10;
      if (p.y >= GROUND_Y - PLAYER_H) {
        p.y = GROUND_Y - PLAYER_H;
        p.vy = 0;
      }
      if (p.y < 10) { p.y = 10; p.vy = 0; }
    }

    // 更新飛行道具與技能判定
    for (let i = projectiles.length - 1; i >= 0; i--) {
      const pr = projectiles[i];
      pr.life--;
      if (pr.gravity) pr.vy += pr.gravity;
      pr.x += pr.vx;
      pr.y += pr.vy;

      if (pr.gravity && pr.y + pr.h >= GROUND_Y) {
        pr.y = GROUND_Y - pr.h;
        pr.vy = -Math.abs(pr.vy) * 0.65; // 骰子彈跳
      }

      let consumed = false;
      const owner = players[pr.ownerId];

      for (const t of activePlayers) {
        if (t.team === pr.team || t.hp <= 0) continue;
        if (pr.pierce && pr.hitIds.includes(t.id)) continue;

        if (pr.x < t.x + PLAYER_W && pr.x + pr.w > t.x &&
            pr.y < t.y + PLAYER_H && pr.y + pr.h > t.y) {
          applyDamage(owner, t, pr.dmg, pr.knockX, pr.knockY, pr.label || '');
          if (pr.pierce) {
            pr.hitIds.push(t.id);
          } else {
            consumed = true;
            break;
          }
        }
      }

      if (consumed || pr.life <= 0 || pr.x < -200 || pr.x > WIDTH + 200) {
        projectiles.splice(i, 1);
      }
    }

    // 勝負判定（至少兩隊都有人時才判勝負，單人練習模式可自由打空氣或假人）
    const leftTeam = activePlayers.filter(p => p.team === 'left');
    const rightTeam = activePlayers.filter(p => p.team === 'right');

    if (leftTeam.length > 0 && rightTeam.length > 0) {
      const leftAlive = leftTeam.some(p => p.hp > 0);
      const rightAlive = rightTeam.some(p => p.hp > 0);

      if (!leftAlive && !rightAlive) {
        winnerTeam = 'draw';
        gameState = 'ROUND_OVER';
      } else if (!leftAlive) {
        winnerTeam = 'right';
        gameState = 'ROUND_OVER';
      } else if (!rightAlive) {
        winnerTeam = 'left';
        gameState = 'ROUND_OVER';
      } else if (roundTimer <= 0) {
        const leftPct = leftTeam.reduce((s, p) => s + p.hp / p.maxHp, 0) / leftTeam.length;
        const rightPct = rightTeam.reduce((s, p) => s + p.hp / p.maxHp, 0) / rightTeam.length;
        winnerTeam = leftPct > rightPct ? 'left' : (rightPct > leftPct ? 'right' : 'draw');
        gameState = 'ROUND_OVER';
      }
    }
  }

  // 廣播精簡狀態封包
  const statePacket = {
    type: 'state',
    gameState,
    pausedBy,
    roundTimer,
    winnerTeam,
    players,
    projectiles,
    effects
  };
  broadcast(statePacket);
}, 1000 / TICK_RATE);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`2D Fighting Server running on port ${PORT}`);
});
