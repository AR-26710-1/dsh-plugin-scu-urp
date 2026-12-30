import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const bundleDir = process.env.SCU_CLIENT_TEST_BUNDLE_DIR
const {
  UNLABELED_FILTER_VALUE,
  UNLABELED_FILTER_LABEL,
  resolveCourseProperty,
  resolveCourseCategory,
  getCoursePropertyBadgeClass,
  summarizeCourseFilterOptions,
  filterSearchCourses,
  togglePropertyFilterSelection,
  normalizeServerCategories,
} = await import(pathToFileURL(path.join(bundleDir, 'grabFilters.mjs')).href)

test('resolveCourseProperty supports direct field, legacy raw fields, code map and weak inference', () => {
  assert.equal(resolveCourseProperty({ courseProperty: '必修', courseCategory: '中华文化' }), '必修')
  assert.equal(resolveCourseProperty({ raw: { kcsxmc: '限选' } }), '限选')
  assert.equal(resolveCourseProperty({ raw: { coursePropertiesName: '选修' } }), '选修')
  assert.equal(resolveCourseProperty({ raw: { kcsxm: '001' } }), '必修')
  assert.equal(resolveCourseProperty({ raw: { KCSX: '002' } }), '选修')
  assert.equal(resolveCourseProperty({ raw: { kcsx: '003' } }), '任选')
  assert.equal(resolveCourseProperty({ courseCategory: '公共必修课' }), '必修')
  assert.equal(resolveCourseProperty({ courseCategory: '通识公选课' }), '任选')
  assert.equal(resolveCourseProperty({ courseCategory: '专业限选' }), '选修')
  assert.equal(resolveCourseProperty({ courseCategory: '中华文化' }, 'school'), '任选')
  assert.equal(resolveCourseProperty({ courseCategory: '中华文化' }, 'depart'), '任选')
  assert.equal(resolveCourseProperty({ courseCategory: '中华文化' }, 'free'), '')
  assert.equal(resolveCourseProperty({ courseProperty: '-', raw: { kcsxmc: 'null' } }, 'plan'), '')
})

test('resolveCourseCategory and badge class helper work cleanly', () => {
  assert.equal(resolveCourseCategory({ courseCategory: '中华文化' }), '中华文化')
  assert.equal(resolveCourseCategory({ raw: { kclbmc: '艺术审美' } }), '艺术审美')
  assert.equal(resolveCourseCategory({}), '')

  assert.equal(getCoursePropertyBadgeClass('必修'), 'scu-badge--blue')
  assert.equal(getCoursePropertyBadgeClass('选修'), 'scu-badge--amber')
  assert.equal(getCoursePropertyBadgeClass('任选'), 'scu-badge--teal')
  assert.equal(getCoursePropertyBadgeClass(''), '')
})

test('summarizeCourseFilterOptions orders properties canonically with unlabeled last', () => {
  const sample = [
    { kcId: '1', courseProperty: '任选', courseCategory: '中华文化' },
    { kcId: '2', courseProperty: '必修', courseCategory: '专业基础' },
    { kcId: '3', courseProperty: '选修', courseCategory: '中华文化' },
    { kcId: '4', courseProperty: '', courseCategory: '' },
    { kcId: '5', courseProperty: '限选', courseCategory: '专业基础' },
  ]
  const { propertyOptions, categoryOptions } = summarizeCourseFilterOptions(sample, 'free')
  assert.deepEqual(propertyOptions, [
    { value: '必修', label: '必修', count: 1 },
    { value: '选修', label: '选修', count: 1 },
    { value: '任选', label: '任选', count: 1 },
    { value: '限选', label: '限选', count: 1 },
    { value: UNLABELED_FILTER_VALUE, label: UNLABELED_FILTER_LABEL, count: 1 },
  ])
  assert.deepEqual(categoryOptions, [
    { value: '中华文化', label: '中华文化', count: 2 },
    { value: '专业基础', label: '专业基础', count: 2 },
    { value: UNLABELED_FILTER_VALUE, label: UNLABELED_FILTER_LABEL, count: 1 },
  ])
})

test('filterSearchCourses applies OR within properties and AND with category', () => {
  const sample = [
    { kcId: '1', courseProperty: '必修', courseCategory: '专业基础' },
    { kcId: '2', courseProperty: '选修', courseCategory: '中华文化' },
    { kcId: '3', courseProperty: '任选', courseCategory: '中华文化' },
    { kcId: '4', courseProperty: '', courseCategory: '' },
  ]

  assert.equal(filterSearchCourses(sample, {}).length, 4)
  assert.deepEqual(
    filterSearchCourses(sample, { properties: ['必修', '选修'] }).map((c) => c.kcId),
    ['1', '2'],
  )
  assert.deepEqual(
    filterSearchCourses(sample, { properties: ['必修', '选修'], category: '中华文化' }).map((c) => c.kcId),
    ['2'],
  )
  assert.deepEqual(
    filterSearchCourses(sample, { properties: [UNLABELED_FILTER_VALUE], category: UNLABELED_FILTER_VALUE }).map((c) => c.kcId),
    ['4'],
  )
})

test('togglePropertyFilterSelection and normalizeServerCategories behave deterministically', () => {
  assert.deepEqual(togglePropertyFilterSelection([], '必修'), ['必修'])
  assert.deepEqual(togglePropertyFilterSelection(['必修'], '选修'), ['必修', '选修'])
  assert.deepEqual(togglePropertyFilterSelection(['必修', '选修'], '必修'), ['选修'])
  assert.deepEqual(togglePropertyFilterSelection(['必修', '选修'], ''), [])

  assert.deepEqual(
    normalizeServerCategories([
      { code: '001', name: '中华文化' },
      { code: '001', name: '重复项' },
      { value: '002', label: '艺术审美' },
      { code: '', name: '无效项' },
      null,
    ]),
    [
      { code: '001', name: '中华文化' },
      { code: '002', name: '艺术审美' },
    ],
  )
})
