import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'

function fields(initial) {
  const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const marker = '    exports.apply = apply'
  let loader
  new Script(source.replace(marker, '    exports.fieldsTest = useField\n' + marker)).runInNewContext({
    window: { __ModuleLoader__: { load: value => { loader = value } } },
  })
  const React = { Component: class {}, createElement: (type, props) => ({ type, props }) }
  const useField = loader.factory(() => React).fieldsTest
  let draft = structuredClone(initial), changes = 0
  return {
    render: () => useField(draft, next => { draft = next; changes++ }),
    draft: () => JSON.parse(JSON.stringify(draft)),
    changes: () => changes,
  }
}

test('masked API keys are not login-password fields; rendering never changes the draft', () => {
  const initial = { memory: { vector: { apiKey: '', apiKeySet: true, model: 'bge-m3' } } }
  const ui = fields(initial)
  for (let i = 0; i < 3; i++) {
    const key = ui.render().text('memory.vector.apiKey', { type: 'password', placeholder: '已保存（不改就留空）' })
    assert.equal(key.props.name, 'memory.vector.apiKey')
    assert.equal(key.props.autoComplete, 'new-password')
    assert.equal(key.props.value, '')
    assert.equal(key.props.type, 'password')
  }
  assert.equal(ui.changes(), 0)
  assert.deepEqual(ui.draft(), initial)
})

test('typing or pasting a replacement key still updates only its own draft field', () => {
  const initial = { memory: { vector: { apiKey: '', apiKeySet: true, model: 'bge-m3' } }, mood: { base: 60 } }
  const ui = fields(initial)
  ui.render().text('memory.vector.apiKey', { type: 'password' }).props.onChange({ target: { value: 'test-key' } })
  assert.deepEqual(ui.draft(), { ...initial, memory: { vector: { ...initial.memory.vector, apiKey: 'test-key' } } })
  assert.equal(ui.changes(), 1)
  ui.render().text('memory.vector.apiKey', { type: 'password' }).props.onChange({ target: { value: '' } })
  assert.deepEqual(ui.draft(), initial)
})

test('shared credential fields get distinct names; text fields and explicit autocomplete remain usable', () => {
  const ui = fields({ memory: { vector: { model: 'bge-m3' } } })
  for (const path of ['voice.minimax.apiKey', 'imageGen.apiKey', 'ext.example.key']) {
    const props = ui.render().text(path, { type: 'password' }).props
    assert.equal(props.name, path)
    assert.equal(props.autoComplete, 'new-password')
  }
  const model = ui.render().text('memory.vector.model').props
  assert.equal(model.type, 'text')
  assert.equal(model.autoComplete, undefined)
  assert.equal(model.value, 'bge-m3')
  assert.equal(ui.render().text('secret', { type: 'password', autoComplete: 'off' }).props.autoComplete, 'off')
})
