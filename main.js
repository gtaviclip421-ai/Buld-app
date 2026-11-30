// Minecraft Buddy engine - runs INSIDE the app (nodejs-mobile). Local instant brain + Gemini only for hard requests.
const cordova = require('cordova-bridge')
const https = require('https')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const send = o => cordova.channel.send(JSON.stringify(o))
const log = (kind, text) => send({ t: 'log', kind, text })
let mineflayer, pathfinder, Movements, goals, Vec3
try {
  mineflayer = require('mineflayer'); const pf = require('mineflayer-pathfinder')
  pathfinder = pf.pathfinder; Movements = pf.Movements; goals = pf.goals; Vec3 = require('vec3')
} catch (e) { log('err', 'Engine load error: ' + e.message) }

let S = { addr: '127.0.0.1:25565', version: '', owner: '', key: '', model: '', cheats: true, maxBots: 1 }
const slots = {}
let armed = null
const ARMOR = { helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' }
const ALIAS = { talwar: 'diamond_sword', sword: 'diamond_sword', pickaxe: 'diamond_pickaxe', axe: 'diamond_axe', shield: 'shield', bow: 'bow', arrow: 'arrow', apple: 'golden_apple', steak: 'cooked_beef' }
const live = () => Object.values(slots).filter(b => b.status === 'ready')
const parseAddr = a => { const m = String(a || '127.0.0.1').trim().split(':'); return [m[0] || '127.0.0.1', +m[1] || 25565] }

// ---------- Gemini (hard requests only) ----------
function gcall(path, body) {
  return new Promise((res, rej) => {
    const d = body ? JSON.stringify(body) : null
    const r = https.request({ host: 'generativelanguage.googleapis.com', path, method: body ? 'POST' : 'GET', headers: { 'x-goog-api-key': S.key, 'content-type': 'application/json' } }, x => {
      let s = ''; x.on('data', c => s += c); x.on('end', () => { try { res(JSON.parse(s)) } catch (e) { rej(e) } })
    })
    r.on('error', rej); r.setTimeout(25000, () => r.destroy(new Error('timeout'))); if (d) r.write(d); r.end()
  })
}
async function autoModel() {
  try {
    const j = await gcall('/v1beta/models?pageSize=200'); if (j.error) throw new Error(j.error.message)
    const ms = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent') && /^models\/gemini-\d/.test(m.name) && !/(tts|image|embed|live|audio|robotics|computer|vision|learnlm|thinking-exp)/.test(m.name))
    const sc = m => parseFloat(m.name.match(/gemini-(\d+(?:\.\d+)?)/)[1]) * 100 + (/flash/.test(m.name) ? (/lite/.test(m.name) ? 20 : 30) : 10) - (/(preview|exp)/.test(m.name) ? 15 : 0)
    ms.sort((a, b) => sc(b) - sc(a))
    if (!ms.length) throw new Error('koi supported model nahi mila')
    S.model = ms[0].name.replace('models/', ''); send({ t: 'model', name: S.model })
  } catch (e) { S.model = ''; send({ t: 'model', name: '', err: e.message }) }
}
async function plan(text, act) {
  const sys = 'You direct Minecraft Java bots for a Hindi/Hinglish gaming video creator filming scenes. Convert the instruction into JSON {"reply":"short Hinglish line","steps":[{"bot":"all or bot name","cmd":"..."}]}. Allowed cmd: follow, follow and hit once, stop, pause, resume, come, search, found, hit me once, armor off, armor on, give me <item> [n], get <item> [n] (creative), pick up items, mine <block> [n], attack, goto x y z, equip <item>, eat, sleep, swing, sneak, unsneak, jump, look at me, say <text>, wait <seconds>, cmd /<command>. Be exact and keep steps in the order of the scene. Bots: ' + act.map(b => b.name).join(', ') + '. JSON only.'
  try {
    if (!S.model) await autoModel(); if (!S.model) return null
    const j = await gcall('/v1beta/models/' + S.model + ':generateContent', { systemInstruction: { parts: [{ text: sys }] }, contents: [{ role: 'user', parts: [{ text: 'State: ' + JSON.stringify(act.map(b => b.snap())) + '\nInstruction: ' + text }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } })
    if (j.error) { log('err', 'Gemini: ' + j.error.message); return null }
    return JSON.parse(j.candidates[0].content.parts[0].text)
  } catch (e) { log('err', 'Gemini error: ' + e.message); return null }
}

// ---------- local instant chat ----------
const TALK = [
  [/^(hello|hi|hey|hlo|helo|namaste|namaskar|oye|yo)\b/, ['Hello bhai!', 'Hey! Bolo kya karna hai?']],
  [/(kaise ho|kya haal|how are you|kya chal raha)/, ['Mast hu bhai, bolo!', 'Ek dum badhiya!']],
  [/(tera naam|tumhara naam|your name|kaun ho|who are you)/, ['Main tumhara bot hu bhai!']],
  [/(thanks|thank you|shukriya|dhanyavaad|thx)/, ['Koi baat nahi bhai!']],
  [/(good job|shabash|badhiya kaam|well done|mast kaam)/, ['Thanks bhai!']],
  [/(bye|alvida|chalta hu)/, ['Bye bhai!']]
]
const talk = t => { if (t.split(/\s+/).length > 4) return null; for (const [re, a] of TALK) if (re.test(t)) return a[Math.floor(Math.random() * a.length)]; return null }

// ---------- bot ----------
function makeBuddy(id, name) {
  const [host, port] = parseAddr(S.addr)
  const bot = mineflayer.createBot({ host, port, username: name, auth: 'offline', version: S.version || undefined })
  bot.loadPlugin(pathfinder)
  const b = { id, name, bot, status: 'joining...' }
  let loop = null, pfOn = false, lastSeen = null, saved = null, cur = null
  const ownerE = () => bot.players[S.owner]?.entity
  const invisible = o => (Number(o.metadata && o.metadata[0]) || 0) & 0x20
  const armorItems = () => bot.inventory.items().filter(i => /_(helmet|chestplate|leggings|boots)$/.test(i.name))
  const goNear = async (p, r = 2) => { try { await bot.pathfinder.goto(new goals.GoalNear(p.x, p.y, p.z, r)) } catch {} }
  const stopAll = () => { if (loop) clearInterval(loop); loop = null; pfOn = false; try { bot.pathfinder.setGoal(null) } catch {} bot.clearControlStates() }
  const noOwner = 'owner dikh nahi raha (paas aao ya username check karo)'

  bot.once('spawn', () => { const mv = new Movements(bot); bot.pathfinder.setMovements(mv); b.status = 'ready' })
  bot.on('physicsTick', () => { const o = ownerE(); if (o && !invisible(o)) lastSeen = o.position.clone() })
  bot.on('kicked', r => { b.status = 'kicked: ' + String(typeof r === 'string' ? r : JSON.stringify(r)).slice(0, 60) })
  bot.on('error', e => { b.status = 'error: ' + e.message })
  bot.on('end', () => { if (b.status === 'ready' || b.status === 'joining...') b.status = 'disconnected' })
  bot.on('chat', (u, m) => { if (u === S.owner && b.id === Math.min(...Object.keys(slots).map(Number))) run(m, 'all') })

  function tail(hit1) { // accurate chase: stays right behind the owner, hits once (optional), never again; auto-searches if owner vanishes
    const o0 = ownerE(); if (!o0) return noOwner
    stopAll(); cur = () => tail(hit1); let hit = !hit1
    loop = setInterval(() => {
      const o = ownerE(); if (!o || invisible(o)) return search()
      const d = o.position.distanceTo(bot.entity.position)
      if (d > 14) { if (!pfOn) { pfOn = true; bot.pathfinder.setGoal(new goals.GoalFollow(o, 2), true) } return }
      if (pfOn) { if (d > 10) return; pfOn = false; bot.pathfinder.setGoal(null); bot.clearControlStates() }
      bot.lookAt(o.position.offset(0, 1.5, 0), true)
      bot.setControlState('forward', d > 1.7); bot.setControlState('sprint', d > 2.6)
      bot.setControlState('jump', bot.entity.isCollidedHorizontally && d > 1.7)
      if (!hit && d <= 3) { bot.attack(o); hit = true }
    }, 100)
    return hit1 ? 'peeche lag gaya, ek hit maarunga' : 'peeche lag gaya'
  }
  function search() { // acts like looking for a vanished player around the last place he was seen
    stopAll(); cur = search; const c = (lastSeen || bot.entity.position).clone(); let n = 0
    loop = setInterval(() => {
      if (++n % 3 === 0) { bot.look(Math.random() * 6.28 - 3.14, (Math.random() - .5) * .5); return }
      const p = c.offset((Math.random() - .5) * 14, 0, (Math.random() - .5) * 14)
      bot.pathfinder.setGoal(new goals.GoalNear(p.x, p.y, p.z, 1))
    }, 1800)
    return 'dhundh raha'
  }
  const A = {
    tail, search,
    stop() { stopAll(); cur = null; saved = null; return 'ruk gaya' },
    pause() { saved = cur; stopAll(); return 'ruka hu (start bolo)' },
    resume() { if (saved) { const f = saved; saved = null; return f() } return 'resume karne ko kuch nahi' },
    come() { const o = ownerE(); if (!o) return noOwner; stopAll(); cur = null; bot.pathfinder.setGoal(new goals.GoalNear(o.position.x, o.position.y, o.position.z, 1)); return 'aa raha' },
    async hitonce() { const o = ownerE(); if (!o) return noOwner; stopAll(); await goNear(o.position, 2); await bot.lookAt(o.position.offset(0, 1.6, 0)); bot.attack(o); return 'ek maara' },
    async found() { stopAll(); cur = null; const o = ownerE(); if (o) await bot.lookAt(o.position.offset(0, 1.6, 0)); return 'mil gaya!' },
    async armoroff() { for (const d of Object.values(ARMOR)) { try { await bot.unequip(d) } catch {} } return 'armor utara' },
    async armoron() { for (const it of armorItems()) { try { await bot.equip(it, ARMOR[it.name.split('_').pop()]) } catch {} } return 'armor pehna' },
    async getitem(n, k) {
      n = ALIAS[n] || n
      if (bot.game.gameMode !== 'creative') { if (S.cheats) { bot.chat(`/give ${bot.username} ${n} ${k || 1}`); return n + ' liya (cmd)' } return 'creative mode nahi hai' }
      const it = bot.registry.itemsByName[n]; if (!it) return n + ' nahi mila'
      const Item = require('prismarine-item')(bot.version); const slot = bot.inventory.firstEmptyHotbarSlot ? bot.inventory.firstEmptyHotbarSlot() : 36
      await bot.creative.setInventorySlot(slot || 36, new Item(it.id, k || 1)); return it.name + ' utha liya'
    },
    async give(n, k) {
      const o = ownerE(); if (!o) return noOwner; n = ALIAS[n] || n
      const find = () => n === 'armor' ? armorItems() : bot.inventory.items().filter(i => i.name.includes(n))
      let items = find()
      if (!items.length && bot.game.gameMode === 'creative' && n !== 'armor') { await A.getitem(n, k || 1); items = find() }
      if (!items.length) { if (S.cheats && n !== 'armor') { bot.chat(`/give ${S.owner} ${n} ${k || 1}`); return n + ' diya (cmd)' } return n + ' nahi hai' }
      await goNear(o.position, 2); await bot.lookAt(o.position.offset(0, 1.6, 0))
      for (const it of items) await bot.toss(it.type, null, k ? Math.min(k, it.count) : it.count)
      return 'de diya ' + n
    },
    async pickup() {
      const es = Object.values(bot.entities).filter(e => e.name === 'item' || e.objectType === 'Item').sort((a, c) => a.position.distanceTo(bot.entity.position) - c.position.distanceTo(bot.entity.position))
      if (!es.length) return 'item nahi dikha'; for (const e of es.slice(0, 6)) await goNear(e.position, .5); return 'utha liya'
    },
    async mine(n, k) {
      stopAll(); n = n || 'log'; k = k || 5
      for (let i = 0; i < k; i++) {
        const t = bot.findBlock({ matching: x => x.name.includes(n), maxDistance: 32 }); if (!t) return i ? 'ho gaya' : n + ' nahi mila'
        await goNear(t.position, 3)
        const tool = bot.inventory.items().find(it => it.name.endsWith(n.includes('log') ? '_axe' : '_pickaxe')); if (tool) { try { await bot.equip(tool, 'hand') } catch {} }
        try { await bot.dig(t) } catch {}
      }
      return 'ho gaya'
    },
    attack() {
      stopAll(); const t = bot.nearestEntity(e => e.type === 'hostile'); if (!t) return 'dushman nahi dikha'
      bot.pathfinder.setGoal(new goals.GoalFollow(t, 2), true)
      loop = setInterval(() => { if (t.isValid && t.position.distanceTo(bot.entity.position) < 3.5) bot.attack(t) }, 500); return 'attack'
    },
    async goto(x, y, z) { stopAll(); await goNear(new Vec3(+x, +y, +z), 1); return 'pahunch gaya' },
    cmd(c) { bot.chat(c.startsWith('/') ? c : '/' + c); return c },
    async equip(n) { const it = bot.inventory.items().find(i => i.name.includes(ALIAS[n] || n)); if (!it) return n + ' nahi hai'; await bot.equip(it, 'hand'); return 'hath me ' + n },
    async eat() { const f = bot.inventory.items().find(i => bot.registry.foods[i.type]); if (!f) return 'khana nahi'; await bot.equip(f, 'hand'); await bot.consume(); return 'kha liya' },
    async sleepBed() { const bed = bot.findBlock({ matching: x => x.name.endsWith('_bed'), maxDistance: 32 }); if (!bed) return 'bed nahi'; await goNear(bed.position, 2); try { await bot.sleep(bed) } catch { return 'neend nahi aayi' } return 'so gaya' },
    swing() { bot.swingArm(); return 'swing' },
    sneak(on) { bot.setControlState('sneak', on); return on ? 'sneak' : 'sneak off' },
    jump() { bot.setControlState('jump', true); setTimeout(() => bot.setControlState('jump', false), 300); return 'kuda' },
    async lookme() { const o = ownerE(); if (o) await bot.lookAt(o.position.offset(0, 1.6, 0)); return 'dekh raha' },
    say(t) { bot.chat(t); return 'bola' },
    async wait(s) { await sleep((+s || 1) * 1000); return 'wait ' + s }
  }
  const HIT1 = /(ek\s*(hi\s*)?(baar\s*)?(hit|maar)|hit once|hit me|one hit)/
  const N = '(-?\\d+)\\s+'
  const RULES = [
    [/^wait\s+(\d+)/, m => A.wait(m[1])],
    [new RegExp('^goto\\s+' + N + N + '(-?\\d+)'), m => A.goto(m[1], m[2], m[3])],
    [/^equip\s+([a-z_]+)/, m => A.equip(m[1])],
    [/^mine\s+([a-z_]+)(?:\s+(\d+))?/, m => A.mine(m[1], +m[2])],
    [/^(?:get|take|le|nikalo|creative)\s+(?:(\d+)\s+)?([a-z_]+)/, m => A.getitem(m[2], +m[1])],
    [/^(?:wait|pause|ruko|ruk|cut|hold on)\b|thodi der|ek minute|ruk ja/, () => A.pause()],
    [/(stop|band karo|bas karo|khatam|cancel)/, () => A.stop()],
    [/^(start|shuru|chalu|action|resume|chalo|aage|continue|go)\b/, () => A.resume()],
    [/(follow|peeche|piche|pichhe|chase|lago|bhaag)/, (m, t) => A.tail(HIT1.test(t))],
    [/(mil gaya|mil gya|found me|dekh liya)/, () => A.found()],
    [/(search|dhund|dhoond|khoj|find me)/, () => A.search()],
    [HIT1, () => A.hitonce()],
    [/(armou?r).*(utar|nikal|remove|take off|off)|(utar|nikal|remove|take off).*(armou?r)/, () => A.armoroff()],
    [/(armou?r).*(pehen|pehn|wear|equip|on\b)/, () => A.armoron()],
    [/(?:give me|mujhe|mereko|mere ko)\s+(?:(\d+)\s+)?([a-z_]+)/, m => A.give(m[2], +m[1])],
    [/^([a-z_]+)\s+(?:do|dedo|de do)$/, m => A.give(m[1])],
    [/(pick up|uthao|utha|collect)/, () => A.pickup()],
    [/(chop|tree|ped|wood|lakdi)/, () => A.mine('log', 5)],
    [/(attack|fight|kill|lad)/, () => A.attack()],
    [/^eat|khao/, () => A.eat()], [/^sleep|so jao/, () => A.sleepBed()], [/^swing/, () => A.swing()],
    [/unsneak|sneak off/, () => A.sneak(false)], [/sneak|jhuk/, () => A.sneak(true)],
    [/\b(come|aao|aa jao|idhar|yahan|yaha)\b/, () => A.come()],
    [/(jump|kud)/, () => A.jump()], [/(look|dekho)/, () => A.lookme()]
  ]
  b.run = async raw => {
    const r = raw.trim(); let m
    if ((m = r.match(/^(?:say|bolo)\s+(.+)/i))) return A.say(m[1])
    if ((m = r.match(/^cmd\s+(.+)/i))) return A.cmd(m[1])
    const t = r.toLowerCase()
    for (const [re, fn] of RULES) if ((m = t.match(re))) { try { return await fn(m, t) } catch (e) { return 'error: ' + e.message } }
    return null
  }
  b.snap = () => { const o = ownerE(); const p = v => [Math.floor(v.x), Math.floor(v.y), Math.floor(v.z)].join(' '); return { name, pos: p(bot.entity.position), owner: o ? p(o.position) : 'not visible', health: bot.health, mode: bot.game.gameMode, inv: bot.inventory.items().slice(0, 15).map(i => i.name + 'x' + i.count) } }
  b.end = () => { try { stopAll(); bot.quit() } catch {} }
  return b
}

// ---------- command runner ----------
const ARM = /\b(jab|jaise hi|when|once)\b[^.]{0,30}?\b(start|shuru|chalu|action)\b\s*(bol\w*|kah\w*|say|ho)?/i
async function ai(text, act) {
  if (!S.key) return log('err', 'Samajh nahi aaya. Simple command bolo (peeche lago, dhundo, ruko) ya Settings me Gemini key daalo.')
  const p = await plan(text, act); if (!p) return log('err', 'Gemini se jawab nahi mila')
  if (p.reply) log('bot', p.reply)
  for (const s of p.steps || []) for (const b of (s.bot === 'all' ? act : act.filter(x => x.name === s.bot))) log('bot', b.name + ': ' + ((await b.run(s.cmd)) || '? ' + s.cmd))
}
async function run(text, target) {
  text = String(text || '').trim(); if (!text) return
  const act = live(); if (!act.length) return log('err', 'Koi bot connected nahi. Bots tab me Connect karo.')
  let ts = target && target !== 'all' ? act.filter(b => b.id === +target) : act
  if (!ts.length) ts = act
  const w = text.split(/\s+/)[0].toLowerCase(), hit = act.find(b => b.name.toLowerCase() === w)
  if (hit) { ts = [hit]; text = text.slice(w.length).trim() } else if (/^(all|sab)$/.test(w)) text = text.slice(w.length).trim()
  if (!text) return
  const tk = talk(text.toLowerCase())
  if (tk) { ts[0].bot.chat(tk); log('bot', ts[0].name + ': ' + tk); return send({ t: 'speak', text: tk }) }
  const am = text.match(ARM)
  if (am) { armed = { text: text.replace(am[0], ' ').replace(/^\s*(tab|to|then)\s+/i, '').trim(), target }; return log('bot', 'Ready! "start" bolo, scene shuru ho jayega') }
  if (armed && /^(start|shuru|chalu|action|go)\b/i.test(text)) { const a = armed; armed = null; return run(a.text, a.target) }
  for (const part of text.split(/\s+(?:then|and then|phir|fir|uske baad)\s+/i)) {
    const rs = await Promise.all(ts.map(async b => [b, await b.run(part)]))
    if (rs[0][1] === null) { await ai(part, ts); continue }
    rs.forEach(([b, r]) => log('bot', b.name + ': ' + r))
  }
}

cordova.channel.on('message', async m => {
  const d = JSON.parse(m)
  try {
    if (d.t === 'settings') { const old = S.key; Object.assign(S, d.s); if (S.key && (S.key !== old || !S.model)) autoModel() }
    else if (d.t === 'connect') {
      if (!mineflayer) return log('err', 'Engine load nahi hua')
      if (!slots[d.id] && Object.keys(slots).length >= S.maxBots) return log('err', 'Slot limit: aur bots ke liye slot unlock karo')
      slots[d.id]?.end(); slots[d.id] = makeBuddy(d.id, d.name)
    }
    else if (d.t === 'disconnect') { slots[d.id]?.end(); delete slots[d.id] }
    else if (d.t === 'cmd') await run(d.text, d.target)
  } catch (e) { log('err', e.message) }
})
setInterval(() => send({ t: 'status', slots: Object.values(slots).map(b => ({ id: b.id, name: b.name, status: b.status })) }), 1000)
send({ t: 'ready' })
