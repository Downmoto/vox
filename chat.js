const log = document.querySelector('main')
const input = document.querySelector('textarea')
const send = document.querySelector('#send')
const cancel = document.querySelector('#cancel')
const status = document.querySelector('#status')
const turns = new Map()
const sidebar = document.querySelector('aside')
const list = document.querySelector('nav')
const create = document.querySelector('#new')
let selected, active, initial

async function api(path, options) {
  const response = await fetch(path, options)
  if (path === '/sessions' && !options) initial = response.headers.get('X-Initial-Session')
  if (!response.ok) {
    const detail = await response.json().catch(() => null)
    throw new Error(detail?.error?.code || 'HTTP ' + response.status)
  }
  if (response.status !== 204) return response.json()
}

function message(id) {
  if (!turns.has(id)) {
    const row = document.createElement('article')
    row.innerHTML = '<p class="user"></p><b>Ethos</b><p class="reply"></p><small></small>'
    log.append(row)
    turns.set(id, { id, row, last: 0, state: 'queued' })
  }
  return turns.get(id)
}

function terminal(state) {
  return ['completed', 'failed', 'cancelled', 'interrupted'].includes(state)
}

function apply(turn, sequence, kind, data) {
  if (sequence <= turn.last) return
  turn.last = sequence
  const reply = turn.row.querySelector('.reply')
  if (kind === 'user_input_original') turn.row.querySelector('.user').textContent = data.text
  if (kind === 'assistant_delta') reply.append(data.text)
  if (kind === 'assistant_final') {
    reply.textContent = data.text
    turn.truncated = data.truncated
  }
  if (kind === 'turn_state') {
    turn.state = data.state
    turn.row.querySelector('small').textContent = data.state === 'completed'
      ? (turn.truncated ? 'Output limit reached' : '') : data.cause || data.state
  }
}

function ready() {
  active = null
  cancel.hidden = true
  send.disabled = false
  status.textContent = 'Ready'
  input.focus()
}

function follow(turn) {
  active = turn
  cancel.hidden = false
  send.disabled = true
  const path = selected.path + '/turns/' + turn.id
  const stream = new EventSource(path + '/events')
  turn.stream = stream
  stream.onopen = () => { if (active === turn) status.textContent = 'Connected' }
  for (const kind of ['user_input_original', 'assistant_delta', 'assistant_final', 'turn_state']) {
    stream.addEventListener(kind, event => {
      if (active !== turn) return
      apply(turn, Number(event.lastEventId), kind, JSON.parse(event.data))
      log.scrollTop = log.scrollHeight
      if (terminal(turn.state)) {
        stream.close()
        ready()
      }
    })
  }
  // EventSource resumes with Last-Event-ID. A terminal status also recovers
  // the final output when the connection drops just before the last event.
  stream.onerror = async () => {
    if (active !== turn) return
    status.textContent = 'Reconnecting…'
    try {
      const result = await api(path)
      if (active !== turn) return
      if (!terminal(result.state)) {
        if (stream.readyState === EventSource.CLOSED) status.textContent = 'Stream closed. Reload to retry.'
        return
      }
      stream.close()
      turn.row.querySelector('.reply').textContent = result.output
      turn.truncated = result.finish_reason === 'length'
      apply(turn, Infinity, 'turn_state', { state: result.state, cause: result.terminal_cause })
      ready()
    } catch {
      if (active === turn) status.textContent = 'Connection lost. Reload to retry.'
    }
  }
}

function addSession(session) {
  const button = document.createElement('button')
  button.textContent = 'Session ' + session.id.slice(0, 8)
  button.title = session.id
  const date = document.createElement('small')
  date.textContent = new Date(session.created_at).toLocaleString([], {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  })
  button.append(date)
  session.button = button
  button.onclick = () => select(session)
  list.append(button)
}

async function loadSessions() {
  const sessions = []
  let cursor
  do {
    const page = await api('/sessions' + (cursor ? '?cursor=' + cursor : ''))
    sessions.push(...page.items)
    cursor = page.next_cursor
  } while (cursor)
  sessions.sort((a, b) => b.created_at.localeCompare(a.created_at))
  sessions.forEach(addSession)
  const first = sessions.find(s => s.id === location.hash.slice(1))
    || sessions.find(s => s.id === initial) || sessions[0]
  if (first) select(first)
  else status.textContent = 'Create a session in Ethos to get started.'
}

function select(session) {
  if (selected) {
    selected.session.draft = input.value
    selected.session.button.removeAttribute('aria-current')
  }
  active?.stream.close()
  active = null
  turns.clear()
  log.replaceChildren()
  input.value = session.draft || ''
  input.disabled = false
  cancel.hidden = true
  send.disabled = true
  create.disabled = false
  session.button.setAttribute('aria-current', 'true')
  window.history.replaceState(null, '', '#' + session.id)
  selected = { session, path: '/sessions/' + session.id }
  status.textContent = 'Loading history…'
  const view = selected
  loadHistory(view).catch(error => {
    if (view === selected) status.textContent = error.message
  })
}

create.onclick = async () => {
  const { agent_id, project_id } = selected.session
  sidebar.inert = true
  input.form.inert = true
  try {
    const session = await api('/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id, project_id }),
    })
    addSession(session)
    list.prepend(session.button)
    list.scrollTop = 0
    select(session)
  } catch (error) {
    status.textContent = error.message
  } finally {
    sidebar.inert = false
    input.form.inert = false
  }
}

async function loadHistory(view) {
  let cursor
  do {
    const page = await api(view.path + '/events' + (cursor ? '?cursor=' + cursor : ''))
    if (view !== selected) return
    for (const event of page.items) {
      if (event.turn_id) apply(message(event.turn_id), event.sequence, event.kind, event.payload)
    }
    cursor = page.next_cursor
  } while (cursor)
  log.scrollTop = log.scrollHeight
  const current = [...turns.values()].find(turn => !terminal(turn.state))
  if (current) follow(current)
  else ready()
}

input.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault()
    if (!send.disabled) input.form.requestSubmit()
  }
}
input.form.onsubmit = async event => {
  event.preventDefault()
  const content = input.value
  if (send.disabled || !content.trim()) return
  send.disabled = true
  status.textContent = 'Sending…'
  sidebar.inert = true
  const { session, path } = selected
  if (session.pending?.content !== content) session.pending = { content, key: crypto.randomUUID() }
  try {
    const { id } = await api(path + '/turns', {
      method: 'POST', headers: { 'Idempotency-Key': session.pending.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    })
    session.pending = null
    if (input.value === content) input.value = ''
    const turn = message(id)
    turn.row.querySelector('.user').textContent = content
    follow(turn)
  } catch (error) {
    status.textContent = error.message
    send.disabled = false
  } finally {
    sidebar.inert = false
  }
}
cancel.onclick = async () => {
  const turn = active
  try {
    await api(selected.path + '/turns/' + turn.id + '/cancel', { method: 'POST' })
  } catch (error) {
    if (active === turn) status.textContent = error.message
  }
}
loadSessions().catch(error => { status.textContent = error.message + ' · Reload to retry' })
