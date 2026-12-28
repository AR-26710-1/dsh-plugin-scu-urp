import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const bundleDir = process.env.SCU_CLIENT_TEST_BUNDLE_DIR
assert.ok(bundleDir, '请通过 `npm run test:client` 运行前端自动化测试')

const utils = await import(pathToFileURL(path.join(bundleDir, 'utils.mjs')).href)

test('safeFixed 正确格式化有效数字并拦截全部异常/边界输入防白屏', () => {
  assert.equal(utils.safeFixed(3.856), '3.86')
  assert.equal(utils.safeFixed('89.5', 1), '89.5')
  assert.equal(utils.safeFixed(0, 2), '0.00')
  assert.equal(utils.safeFixed(-12.345, 2), '-12.35')

  // 边界与非法输入均应优雅降级为 fallback
  assert.equal(utils.safeFixed(null), '--')
  assert.equal(utils.safeFixed(undefined), '--')
  assert.equal(utils.safeFixed(''), '--')
  assert.equal(utils.safeFixed(true), '--')
  assert.equal(utils.safeFixed(false), '--')
  assert.equal(utils.safeFixed(Number.NaN), '--')
  assert.equal(utils.safeFixed(Number.POSITIVE_INFINITY), '--')
  assert.equal(utils.safeFixed(Number.NEGATIVE_INFINITY), '--')
  assert.equal(utils.safeFixed('not-a-number', 2, '0.00'), '0.00')
  assert.equal(utils.safeFixed({}, 2, 'N/A'), 'N/A')
})

test('safeArray 对非数组脏数据始终返回空数组防 .map/.filter 崩溃', () => {
  const arr = [1, 2, 3]
  assert.equal(utils.safeArray(arr), arr)
  assert.deepEqual(utils.safeArray(null), [])
  assert.deepEqual(utils.safeArray(undefined), [])
  assert.deepEqual(utils.safeArray('corrupted'), [])
  assert.deepEqual(utils.safeArray({ length: 2 }), [])
  assert.deepEqual(utils.safeArray(42), [])
})

test('parseWeekDescription 支持区间、单双周、离散周与空值兜底', () => {
  assert.deepEqual(utils.parseWeekDescription('1-4周'), [1, 2, 3, 4])
  assert.deepEqual(utils.parseWeekDescription('1-6单周'), [1, 3, 5])
  assert.deepEqual(utils.parseWeekDescription('1-6双周'), [2, 4, 6])
  assert.deepEqual(utils.parseWeekDescription('第3, 7, 11周'), [3, 7, 11])
  assert.equal(utils.parseWeekDescription('').length, 16)
  assert.equal(utils.parseWeekDescription(null).length, 16)
})

test('calculateCurrentAcademicWeek 防御非法日期字符串并钳位至 [1, 25]', () => {
  assert.equal(utils.calculateCurrentAcademicWeek(null), 1)
  assert.equal(utils.calculateCurrentAcademicWeek('bad-date'), 1)
  assert.equal(utils.calculateCurrentAcademicWeek('1999-01-01'), 1)
  assert.equal(utils.calculateCurrentAcademicWeek('2099-09-01'), 1)
  assert.equal(utils.calculateCurrentAcademicWeek('2020-01-01'), 25)
  const todayStr = utils.formatLocalDate(new Date())
  assert.equal(utils.calculateCurrentAcademicWeek(todayStr), 1)
})

test('scoreToScuGpa 覆盖川大 4.0 百分制边界与中英文等级制', () => {
  assert.equal(utils.scoreToScuGpa(90), 4.0)
  assert.equal(utils.scoreToScuGpa(85), 3.7)
  assert.equal(utils.scoreToScuGpa(82), 3.3)
  assert.equal(utils.scoreToScuGpa(78), 3.0)
  assert.equal(utils.scoreToScuGpa(75), 2.7)
  assert.equal(utils.scoreToScuGpa(72), 2.3)
  assert.equal(utils.scoreToScuGpa(68), 2.0)
  assert.equal(utils.scoreToScuGpa(64), 1.5)
  assert.equal(utils.scoreToScuGpa(60), 1.0)
  assert.equal(utils.scoreToScuGpa(59.9), 0.0)
  assert.equal(utils.scoreToScuGpa('优秀'), 4.0)
  assert.equal(utils.scoreToScuGpa('良好'), 3.3)
  assert.equal(utils.scoreToScuGpa('a-'), 3.7)
  assert.equal(utils.scoreToScuGpa('不及格'), 0.0)
  assert.equal(utils.scoreToScuGpa(null), 0.0)
})

test('getCoursePalette 与 getOfficialScuTimetable 稳定映射', () => {
  const p1 = utils.getCoursePalette('高等数学')
  const p2 = utils.getCoursePalette('高等数学')
  assert.deepEqual(p1, p2)
  assert.ok(utils.getCoursePalette('', -3)?.accent)
  assert.equal(utils.getOfficialScuTimetable('望江校区')[0].start, '08:00')
  assert.equal(utils.getOfficialScuTimetable('02')[0].start, '08:00')
  assert.equal(utils.getOfficialScuTimetable('江安')[0].start, '08:15')
})
