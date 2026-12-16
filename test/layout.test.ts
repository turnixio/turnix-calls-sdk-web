import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { chooseArrangement, computeLayout, gridRects, type LayoutInput } from '../src/ui/layout.ts'

const base: LayoutInput = { width: 1200, height: 700, selfId: 'me', remoteIds: [], view: 'auto', pinnedId: null, sharingId: null, selfSharing: false, activeSpeakerId: null }

describe('call layout', () => {
  test('alone: you fill the stage', () => {
    const r = computeLayout(base)
    assert.equal(r.arrangement, 'solo')
    assert.deepEqual(r.rects.get('me'), { x: 0, y: 0, w: 1200, h: 700 })
  })

  test('one other person: they fill the stage, you in the corner', () => {
    const r = computeLayout({ ...base, remoteIds: ['a'] })
    assert.equal(r.arrangement, 'duo')
    assert.equal(r.mainId, 'a')
    assert.equal(r.pipId, 'me')
    const pip = r.rects.get('me')!
    assert.ok(pip.x + pip.w < 1200 && pip.y + pip.h < 700 && pip.w < 300)
  })

  test('three or more: grid; tiles do not overlap and stay inside', () => {
    const r = computeLayout({ ...base, remoteIds: ['a', 'b', 'c', 'd'] })
    assert.equal(r.arrangement, 'grid')
    const rects = [...r.rects.values()]
    assert.equal(rects.length, 5)
    for (const a of rects) {
      assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= 1200.01 && a.y + a.h <= 700.01)
      for (const b of rects) if (a !== b) assert.ok(a.x + a.w <= b.x + 0.01 || b.x + b.w <= a.x + 0.01 || a.y + a.h <= b.y + 0.01 || b.y + b.h <= a.y + 0.01)
    }
  })

  test('screen share or pin switches to speaker view with that person big', () => {
    assert.equal(chooseArrangement({ ...base, remoteIds: ['a', 'b'], sharingId: 'b' }), 'speaker')
    const shared = computeLayout({ ...base, remoteIds: ['a', 'b'], sharingId: 'b' })
    assert.equal(shared.mainId, 'b')
    const pinned = computeLayout({ ...base, remoteIds: ['a', 'b', 'c'], pinnedId: 'me', sharingId: 'b' })
    assert.equal(pinned.mainId, 'me')
  })

  test('speaker view follows the active speaker; strip on the right of wide stages', () => {
    const r = computeLayout({ ...base, view: 'speaker', remoteIds: ['a', 'b'], activeSpeakerId: 'b' })
    assert.equal(r.mainId, 'b')
    assert.ok(r.rects.get('a')!.x > r.rects.get('b')!.w)
  })

  test('too many for the strip: "+N" tile, the rest hidden', () => {
    const ids = Array.from({ length: 12 }, (_, k) => `p${k}`)
    const r = computeLayout({ ...base, width: 1200, height: 400, view: 'speaker', remoteIds: ids })
    assert.ok(r.overflow)
    assert.equal(r.hidden.length, r.overflow!.count)
    assert.equal(r.rects.size + r.hidden.length, 13)
  })

  test('grid uses portrait tiles on a phone', () => {
    const [a, b] = gridRects(2, 390, 700)
    assert.ok(a!.h > a!.w && b!.y > a!.y)
  })
})
