import { TelegramClient, WebCryptoProvider } from '@mtcute/web'
import { InputMedia } from '@mtcute/core'
import QRCode from 'qrcode'

const $ = (id) => document.getElementById(id)
const TITLE = 'Foto — мои фото'
const ABOUT = 'foto-storage-v1'
let tg, chat, busy = false
let items = []

const status = (t = '') => { $('status').textContent = t }
const show = (id) => ['setup', 'login', 'app'].forEach((s) => { $(s).hidden = s !== id })
const fail = (e) => { console.error(e); status('Ошибка: ' + (e?.text || e?.message || e)) }

function ask(label, type = 'text') {
  $('ask').hidden = false
  $('asklabel').textContent = label
  const input = $('answer')
  input.type = type; input.value = ''; input.focus()
  return new Promise((resolve) => {
    $('ask').onsubmit = (e) => { e.preventDefault(); $('ask').hidden = true; resolve(input.value.trim()) }
  })
}

async function init() {
  const keys = JSON.parse(localStorage.getItem('keys') || 'null')
  if (!keys) return show('setup')
  tg = new TelegramClient({
    apiId: keys.id, apiHash: keys.hash, storage: 'foto-session',
    crypto: new WebCryptoProvider({ wasmInput: new URL('./mtcute-simd.wasm', location.href) }),
    disableUpdates: true,
  })
  status('Подключаюсь…')
  try {
    await tg.connect()
    await tg.getMe()
  } catch (e) {
    if (!/AUTH_KEY|SESSION|UNAUTHORIZED/i.test(e?.text || e?.message || '') && e?.code !== 401) return fail(e)
    status(''); return show('login')
  }
  await openApp()
}

async function login(byQr) {
  $('byqr').disabled = $('byphone').disabled = true
  status('')
  try {
    const password = () => ask('Пароль двухэтапной защиты', 'password')
    if (byQr) {
      await tg.start({
        qrCodeHandler: (url) => { $('qrbox').hidden = false; QRCode.toCanvas($('qr'), url, { width: 240 }) },
        password,
      })
    } else {
      await tg.start({
        phone: () => ask('Номер телефона с кодом страны', 'tel'),
        code: () => ask('Код из Telegram'),
        password,
        invalidCodeCallback: (t) => status(t === 'code' ? 'Неверный код' : 'Неверный пароль'),
      })
    }
    $('qrbox').hidden = true
    await openApp()
  } catch (e) { fail(e) } finally { $('byqr').disabled = $('byphone').disabled = false }
}

async function findChannel() {
  const saved = Number(localStorage.getItem('chat'))
  if (saved) {
    try { await tg.getChat(saved); return saved } catch { localStorage.removeItem('chat') }
  }
  // Свой канал с нужными названием и описанием, иначе создаём новый
  for await (const d of tg.iterDialogs()) {
    const p = d.peer
    if (p.type === 'chat' && p.title === TITLE && p.isCreator) {
      const full = await tg.getFullChat(p.id)
      if (full.bio === ABOUT) return p.id
    }
  }
  return (await tg.createChannel({ title: TITLE, description: ABOUT })).id
}

async function openApp() {
  show('app'); $('tools').hidden = false
  status('Открываю хранилище…')
  chat = await findChannel()
  localStorage.setItem('chat', String(chat))
  await reload()
}

const tag = (text, key) => text.match(new RegExp(`#${key}_([0-9a-f]{16})`))?.[1]
const albumOf = (text) => text.match(/#a_([\p{L}\p{N}_]+)/u)?.[1] || ''

// Читаем весь список сразу (без самих файлов): так альбомы, пары HEIC и поиск дубликатов всегда полные
async function reload() {
  status('Загружаю список…')
  const all = []
  let offset
  do {
    const page = await tg.getHistory(chat, { limit: 100, offset })
    for (const m of page) {
      const doc = m.media
      if (doc?.type !== 'document' || !doc.mimeType.startsWith('image/')) continue
      all.push({ msg: m, doc, album: albumOf(m.text), own: tag(m.text, 'f'), preview: tag(m.text, 'p') })
    }
    offset = page.next
    status(`Загружаю список… ${all.length}`)
  } while (offset)
  items = all
  status('')
  render()
}

// HEIC хранится парой: оригинал (#f_) и JPEG-копия (#p_). В галерее показываем копию.
function visible() {
  const previews = new Set(items.map((i) => i.preview).filter(Boolean))
  return items.filter((i) => !(i.own && previews.has(i.own)))
}
const originalOf = (item) => (item.preview && items.find((i) => i.own === item.preview)) || item

// не больше 4 одновременных загрузок
let running = 0
const queue = []
function limited(fn) {
  return new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); pump() })
}
function pump() {
  while (running < 4 && queue.length) {
    const { fn, resolve, reject } = queue.shift()
    running++
    fn().then(resolve, reject).finally(() => { running--; pump() })
  }
}

const thumbCache = new Map()
async function thumbUrl(item) {
  const id = item.msg.id
  if (!thumbCache.has(id)) {
    const loc = item.doc.getThumbnail('m') || item.doc.thumbnails.find((t) => !t.isVideo && t.type !== 'i' && t.type !== 'j') || item.doc
    const bytes = await limited(() => tg.downloadAsBuffer(loc))
    thumbCache.set(id, URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' })))
  }
  return thumbCache.get(id)
}

const observer = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue
    observer.unobserve(e.target)
    thumbUrl(e.target.item).then((url) => { e.target.firstChild.src = url }).catch(console.error)
  }
}, { rootMargin: '300px' })

function render() {
  const albums = [...new Set(items.map((i) => i.album).filter(Boolean))].sort()
  const current = $('filter').value
  $('filter').replaceChildren(new Option('Все альбомы', ''), ...albums.map((a) => new Option(a.replaceAll('_', ' '), a)))
  $('filter').value = albums.includes(current) ? current : ''
  observer.disconnect()
  const nodes = []
  let month = ''
  for (const item of visible()) {
    if ($('filter').value && item.album !== $('filter').value) continue
    const m = item.msg.date.toLocaleDateString('ru', { month: 'long', year: 'numeric' })
    if (m !== month) { month = m; const h = document.createElement('h3'); h.textContent = m; nodes.push(h) }
    const b = document.createElement('button')
    b.className = 'tile'; b.item = item
    const img = document.createElement('img'); img.alt = item.doc.fileName || 'фото'
    b.append(img); b.onclick = () => openViewer(item)
    observer.observe(b); nodes.push(b)
  }
  $('grid').replaceChildren(...nodes)
}

let opened, fullUrl
async function openViewer(item) {
  opened = item
  $('caption').textContent = originalOf(item).doc.fileName || ''
  $('full').removeAttribute('src')
  $('viewer').showModal()
  try {
    $('full').src = await thumbUrl(item)
    const bytes = await tg.downloadAsBuffer(item.doc)
    if (opened !== item || !$('viewer').open) return
    URL.revokeObjectURL(fullUrl)
    fullUrl = URL.createObjectURL(new Blob([bytes], { type: item.doc.mimeType }))
    $('full').src = fullUrl
  } catch (e) { fail(e) }
}

async function download() {
  const src = originalOf(opened)
  $('download').disabled = true
  try {
    const bytes = await tg.downloadAsBuffer(src.doc)
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([bytes]))
    a.download = src.doc.fileName || 'photo'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 60000)
  } catch (e) { fail(e) } finally { $('download').disabled = false }
}

async function remove() {
  if (!confirm('Удалить это фото из Telegram? Вернуть будет нельзя.')) return
  const msgs = [...new Set([opened.msg, originalOf(opened).msg])]
  try {
    await tg.deleteMessages(msgs)
    items = items.filter((i) => !msgs.includes(i.msg))
    $('viewer').close(); render()
  } catch (e) { fail(e) }
}

async function hashOf(file) {
  const h = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  return [...new Uint8Array(h)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function makeThumb(blob) {
  try {
    const bmp = await createImageBitmap(blob)
    const k = Math.min(1, 320 / Math.max(bmp.width, bmp.height))
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k))
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height)
    bmp.close()
    const t = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.8))
    return new Uint8Array(await t.arrayBuffer())
  } catch { return undefined }
}

async function send(file, caption) {
  const thumb = await makeThumb(file)
  await tg.sendMedia(chat, InputMedia.document(file, { fileName: file.name, fileMime: file.type || 'image/heic', thumb }), {
    caption,
    progressCallback: (done, total) => status(`${file.name}: ${Math.round((done / total) * 100)}%`),
  })
}

async function upload(files) {
  if (busy) return status('Дождитесь окончания текущей загрузки')
  busy = true
  const album = $('album').value.trim().replace(/[^\p{L}\p{N}]+/gu, '_')
  const extra = album ? ` #a_${album}` : ''
  let added = 0, skipped = 0
  const errors = []
  const sent = new Set()
  try {
    for (const file of files) {
      const heic = /\.(heic|heif)$/i.test(file.name)
      if (!heic && !file.type.startsWith('image/')) continue
      try {
        status(`Проверяю ${file.name}…`)
        const hash = await hashOf(file)
        const hasOriginal = sent.has(`f${hash}`) || items.some((i) => i.own === hash)
        const hasCopy = sent.has(`p${hash}`) || items.some((i) => i.preview === hash)
        if (heic) {
          if (hasOriginal && hasCopy) { skipped++; continue }
          if (!hasOriginal) { await send(file, `#f_${hash}${extra}`); sent.add(`f${hash}`) }
          if (!hasCopy) {
            status(`Делаю JPEG-копию ${file.name}…`)
            const { heicTo } = await import('heic-to/csp')
            const jpg = await heicTo({ blob: file, type: 'image/jpeg', quality: 0.85 })
            await send(new File([jpg], file.name.replace(/\.\w+$/, '.jpg'), { type: 'image/jpeg' }), `#p_${hash}${extra}`)
            sent.add(`p${hash}`)
          }
        } else {
          if (hasOriginal) { skipped++; continue }
          await send(file, `#f_${hash}${extra}`)
          sent.add(`f${hash}`)
        }
        added++
      } catch (e) { console.error(e); errors.push(`${file.name}: ${e?.text || e?.message || e}`) }
    }
    await reload()
    status(`Добавлено: ${added}, уже были: ${skipped}` + (errors.length ? `. Не загрузились: ${errors.join('; ')}` : ''))
  } catch (e) { fail(e) } finally { busy = false }
}

$('keys').onsubmit = (e) => {
  e.preventDefault()
  const f = new FormData(e.target)
  localStorage.setItem('keys', JSON.stringify({ id: Number(f.get('id')), hash: f.get('hash').trim() }))
  location.reload()
}
$('rekey').onclick = () => { localStorage.removeItem('keys'); location.reload() }
$('byqr').onclick = () => login(true)
$('byphone').onclick = () => login(false)
$('logout').onclick = async () => {
  if (!confirm('Выйти из Telegram на этом устройстве?')) return
  try { await tg.logOut() } catch (e) { return fail(e) }
  localStorage.removeItem('chat'); location.reload()
}
$('file').onchange = (e) => { upload([...e.target.files]); e.target.value = '' }
$('filter').onchange = render
$('close').onclick = () => $('viewer').close()
$('download').onclick = download
$('remove').onclick = remove
const drop = $('drop')
document.ondragover = (e) => { e.preventDefault(); drop.classList.add('over') }
document.ondragleave = () => drop.classList.remove('over')
document.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); if (chat) upload([...e.dataTransfer.files]) }
window.onbeforeunload = () => (busy ? true : undefined)

init().catch(fail)
