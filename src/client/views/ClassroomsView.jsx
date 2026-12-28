import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { apiFetch, safeReadJson } from '../api.js'
import { getOfficialScuTimetable, formatLocalDate } from '../utils.js'
import { RefreshIcon, SnowflakeIcon, SearchIcon, LibraryIcon, ClockIcon } from '../icons.jsx'
import { Modal, SkeletonCards, ErrorBanner, EmptyState } from '../components/UiPrimitives.jsx'

// 与后端 urp_client.SCU_BUILDINGS_DICT 保持一致的兜底教学楼字典
const BUILDINGS_BY_CAMPUS = {
  '03': [
    { code: '301', name: '一教A座' },
    { code: '302', name: '一教B座' },
    { code: '303', name: '一教C座' },
    { code: '304', name: '一教D座' },
    { code: '305', name: '综合楼B座' },
    { code: '306', name: '综合楼C座' },
    { code: '334', name: '二基楼B座' },
    { code: '340', name: '文科楼一区' },
    { code: '347', name: '文科楼二区' },
    { code: '349', name: '文科楼三区' },
    { code: '353', name: '文科楼四区' },
  ],
  '01': [
    { code: '104', name: '基教楼A座' },
    { code: '105', name: '基教楼C座' },
    { code: '108', name: '基教楼B座' },
    { code: '101', name: '一教' },
    { code: '102', name: '二教' },
    { code: '103', name: '三教' },
    { code: '155', name: '四教' },
    { code: '106', name: '五教' },
    { code: '176', name: '文科楼' },
  ],
  '02': [
    { code: '201', name: '临医楼' },
    { code: '202', name: '二教' },
    { code: '203', name: '三教' },
    { code: '207', name: '四教' },
    { code: '208', name: '八教' },
    { code: '218', name: '逸夫楼' },
    { code: '220', name: '第四教学楼' },
    { code: '221', name: '第六教学楼' },
  ],
}

const SESSION_GROUPS = [
  { key: 'morning', label: '上午', sessions: [1, 2, 3, 4] },
  { key: 'afternoon', label: '下午', sessions: [5, 6, 7, 8, 9] },
  { key: 'evening', label: '晚上', sessions: [10, 11, 12] },
]

/**
 * 兼容读取后端 12 元布尔数组 room.sessions (true=空闲, false=占用) 与 room.occupiedSessions
 */
function getOccupiedSessions(room) {
  if (!room) return []
  if (Array.isArray(room.sessions) && room.sessions.length > 0) {
    return room.sessions
      .map((isFree, idx) => (!isFree ? idx + 1 : null))
      .filter(Boolean)
  }
  if (Array.isArray(room.occupiedSessions)) {
    return room.occupiedSessions
  }
  return []
}

export function ClassroomsView({ onRequireLogin }) {
  const [baseDateStr, setBaseDateStr] = useState(() => formatLocalDate(new Date(), 0))
  const todayStr = baseDateStr
  const tomorrowStr = useMemo(() => formatLocalDate(new Date(baseDateStr.replace(/-/g, '/')), 1), [baseDateStr])
  const dayAfterStr = useMemo(() => formatLocalDate(new Date(baseDateStr.replace(/-/g, '/')), 2), [baseDateStr])

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [campus, setCampus] = useState('03')
  const [building, setBuilding] = useState('301')
  const [selectedDate, setSelectedDate] = useState(baseDateStr)

  // 常驻跨午夜自动推进“今天 / 明天 / 后天”基准日期
  useEffect(() => {
    const checkRollover = () => {
      if (document.visibilityState !== 'visible') return
      const nowStr = formatLocalDate(new Date(), 0)
      if (nowStr !== baseDateStr) {
        setBaseDateStr(nowStr)
        setSelectedDate((prev) => (prev === baseDateStr ? nowStr : prev))
      }
    }
    window.addEventListener('focus', checkRollover)
    document.addEventListener('visibilitychange', checkRollover)
    return () => {
      window.removeEventListener('focus', checkRollover)
      document.removeEventListener('visibilitychange', checkRollover)
    }
  }, [baseDateStr])
  const [selectedSession, setSelectedSession] = useState(0)
  const [selectedTimeSlot, setSelectedTimeSlot] = useState('all')
  const [filterMode, setFilterMode] = useState('ALL')
  const [searchKw, setSearchKw] = useState('')
  const [data, setData] = useState({ classrooms: [], buildings: [], targetSessions: [], timetable: [] })
  const [activeRoom, setActiveRoom] = useState(null)
  const roomCacheRef = useRef(new Map())
  const abortRef = useRef(null)

  const fetchClassrooms = useCallback(async (forceRefresh = false) => {
    const q = new URLSearchParams({ campus, building, date: selectedDate })
    if (selectedSession > 0) q.set('session', String(selectedSession))
    else if (selectedTimeSlot !== 'all') q.set('timeSlot', selectedTimeSlot)
    const cacheKey = q.toString()

    if (!forceRefresh) {
      const hit = roomCacheRef.current.get(cacheKey)
      if (hit && Date.now() - hit.ts < 60000) {
        setData(hit.data)
        setLoading(false)
        setError('')
        return
      }
    }

    if (abortRef.current) {
      abortRef.current.abort()
    }
    const controller = new AbortController()
    abortRef.current = controller

    setLoading(true)
    setError('')
    try {
      const resp = await apiFetch(`/api/classrooms/free?${cacheKey}`, { signal: controller.signal })
      if (resp.status === 401) return onRequireLogin()
      const d = await safeReadJson(resp, {})
      if (!resp.ok) throw new Error(d.detail || '获取自习室数据失败')
      if (roomCacheRef.current.size > 40) roomCacheRef.current.clear()
      roomCacheRef.current.set(cacheKey, { ts: Date.now(), data: d })
      setData(d)
    } catch (e) {
      if (e?.name === 'AbortError') return
      setError(e.message || '查询空闲教室失败')
    } finally {
      if (abortRef.current === controller) {
        setLoading(false)
      }
    }
  }, [campus, building, selectedDate, selectedSession, selectedTimeSlot, onRequireLogin])

  useEffect(() => {
    fetchClassrooms(false)
    return () => {
      if (abortRef.current) abortRef.current.abort()
    }
  }, [fetchClassrooms])

  const handleCampusChange = (c) => {
    setCampus(c)
    setBuilding(c === '03' ? '301' : c === '01' ? '104' : '201')
  }

  const buildingList = data.buildings?.length
    ? data.buildings.map((b) => ({ code: b.code || b.id, name: b.name }))
    : BUILDINGS_BY_CAMPUS[campus] || []

  const allRooms = data.classrooms || []
  const filteredRooms = useMemo(() => {
    const kw = searchKw.toLowerCase().trim()
    return allRooms.filter((r) => {
      if (filterMode === 'TARGET_FREE' && !r.isTargetFree) return false
      if (filterMode === 'FREE_ALL_DAY' && !r.isFreeAllDay) return false
      if (filterMode === 'HAS_AC' && !r.hasAirConditioner) return false
      if (kw && !String(r.name || '').toLowerCase().includes(kw)) return false
      return true
    })
  }, [allRooms, filterMode, searchKw])

  const counts = useMemo(
    () => ({
      all: allRooms.length,
      targetFree: allRooms.filter((r) => r.isTargetFree).length,
      freeAllDay: allRooms.filter((r) => r.isFreeAllDay).length,
      hasAc: allRooms.filter((r) => r.hasAirConditioner).length,
    }),
    [allRooms]
  )

  const currentTimetable = data.timetable?.length === 12 ? data.timetable : getOfficialScuTimetable(campus)
  const activeTargetSessions = data.targetSessions || (selectedSession > 0 ? [selectedSession] : [])
  const activeRoomOccupied = useMemo(() => getOccupiedSessions(activeRoom), [activeRoom])

  const freeBg = 'color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--scu-green)) 14%, transparent)'
  const occBg = 'color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--scu-red)) 12%, transparent)'
  const freeFg = 'var(--dsw-alias-state-success-primary, var(--scu-green))'
  const occFg = 'var(--dsw-alias-state-error-primary, var(--scu-red))'

  return (
    <div className="scu-fade-in">
      {/* 重构为清晰的上下两层筛选工作栏 */}
      <div className="scu-card" style={{ marginBottom: 16, padding: '14px 16px' }}>
        {/* 第一层：校区 + 日期 + 刷新 */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 10,
            paddingBottom: 12,
            borderBottom: '1px solid var(--dsw-alias-border-l1, var(--scu-border))',
            marginBottom: 12,
          }}
        >
          <div className="scu-toolbar-group" style={{ gap: 10, flexWrap: 'wrap' }}>
            <div className="scu-seg">
              {[
                { code: '03', label: '江安' },
                { code: '01', label: '望江' },
                { code: '02', label: '华西' },
              ].map((c) => (
                <button
                  key={c.code}
                  type="button"
                  className={`scu-seg-btn ${campus === c.code ? 'is-active' : ''}`}
                  onClick={() => handleCampusChange(c.code)}
                >
                  {c.label}
                </button>
              ))}
            </div>

            <div className="scu-toolbar-group" style={{ gap: 6 }}>
              {[
                { val: todayStr, label: '今天' },
                { val: tomorrowStr, label: '明天' },
                { val: dayAfterStr, label: '后天' },
              ].map((d) => (
                <button
                  key={d.val}
                  type="button"
                  className={`scu-chip ${selectedDate === d.val ? 'is-active' : ''}`}
                  onClick={() => setSelectedDate(d.val)}
                >
                  {d.label}
                </button>
              ))}
              <input
                type="date"
                className="scu-input scu-num"
                style={{ width: 136, padding: '4px 8px', fontSize: 12 }}
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
                aria-label="选择查询日期"
              />
            </div>
          </div>

          <div className="scu-toolbar-group" style={{ gap: 8 }}>
            {data.targetLabel && (
              <span className="scu-num" style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>
                <ClockIcon size={12} style={{ marginRight: 4 }} />
                {data.targetLabel}
              </span>
            )}
            <button type="button" className="scu-btn scu-btn--sm" onClick={() => fetchClassrooms(true)} disabled={loading}>
              <RefreshIcon size={13} className={loading ? 'scu-spin' : ''} /> 刷新
            </button>
          </div>
        </div>

        {/* 第二层：教学楼统一胶囊 + 时段/快捷条件/搜索 */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {buildingList.map((b) => (
              <button
                key={b.code}
                type="button"
                className={`scu-chip ${building === b.code ? 'is-active' : ''}`}
                onClick={() => setBuilding(b.code)}
              >
                {b.name}
              </button>
            ))}
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div className="scu-toolbar-group" style={{ gap: 8, flexWrap: 'wrap' }}>
              <div className="scu-seg">
                {[
                  { key: 'all', label: '全天' },
                  { key: 'morning', label: '上午' },
                  { key: 'afternoon', label: '下午' },
                  { key: 'evening', label: '晚上' },
                ].map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    className={`scu-seg-btn ${selectedSession === 0 && selectedTimeSlot === t.key ? 'is-active' : ''}`}
                    onClick={() => {
                      setSelectedSession(0)
                      setSelectedTimeSlot(t.key)
                    }}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              <select
                className="scu-select scu-num"
                style={{ width: 168, padding: '5px 9px', fontSize: 12 }}
                value={selectedSession}
                onChange={(e) => setSelectedSession(Number(e.target.value))}
                aria-label="按具体单节筛选"
              >
                <option value={0}>按大时段筛选</option>
                {currentTimetable.map((t) => (
                  <option key={t.session} value={t.session}>
                    第 {t.session} 节 ({t.start}-{t.end})
                  </option>
                ))}
              </select>
            </div>

            <div className="scu-toolbar-group" style={{ gap: 6, flexWrap: 'wrap' }}>
              {[
                { key: 'ALL', label: '全部', count: counts.all },
                { key: 'TARGET_FREE', label: '当前空闲', count: counts.targetFree },
                { key: 'FREE_ALL_DAY', label: '全天空', count: counts.freeAllDay },
                { key: 'HAS_AC', label: '空调', count: counts.hasAc },
              ].map((f) => (
                <button
                  key={f.key}
                  type="button"
                  className={`scu-chip ${filterMode === f.key ? 'is-active' : ''}`}
                  onClick={() => setFilterMode(f.key)}
                >
                  <span>{f.label}</span>
                  <span className="scu-num" style={{ opacity: 0.72 }}>
                    {f.count}
                  </span>
                </button>
              ))}

              <div style={{ position: 'relative', width: 146 }}>
                <SearchIcon
                  size={13}
                  style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--scu-text-sub)' }}
                />
                <input
                  className="scu-input"
                  style={{ paddingLeft: 28, paddingTop: 5, paddingBottom: 5, fontSize: 12 }}
                  placeholder="搜教室号..."
                  value={searchKw}
                  onChange={(e) => setSearchKw(e.target.value)}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      <ErrorBanner message={error} onRetry={() => fetchClassrooms(true)} />

      {loading ? (
        <SkeletonCards count={6} height={116} />
      ) : filteredRooms.length === 0 ? (
        <EmptyState
          icon={<LibraryIcon size={28} />}
          title="暂无匹配的空闲教室"
          subtitle="请尝试切换教学楼、日期或放宽筛选条件"
        />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(276px, 1fr))', gap: 12 }}>
          {filteredRooms.map((room, idx) => {
            const occupied = getOccupiedSessions(room)
            const freeCount = Math.max(0, 12 - occupied.length)
            return (
              <div
                key={room.roomNumber || room.name || idx}
                className="scu-card scu-card--interactive"
                role="button"
                tabIndex={0}
                onClick={() => setActiveRoom(room)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setActiveRoom(room)
                  }
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, gap: 8 }}>
                  <div style={{ fontSize: 14.5, fontWeight: 650 }}>{room.name}</div>
                  <div style={{ display: 'flex', gap: 5, flexShrink: 0 }}>
                    {room.hasAirConditioner && (
                      <span className="scu-badge scu-badge--blue" title="配有空调">
                        <SnowflakeIcon size={11} /> 空调
                      </span>
                    )}
                    <span className={`scu-badge ${room.isTargetFree ? 'scu-badge--green' : 'scu-badge--amber'}`}>
                      {room.isTargetFree ? '空闲' : '部分占用'}
                    </span>
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    fontSize: 11.5,
                    color: 'var(--scu-text-sub)',
                    marginBottom: 11,
                  }}
                  className="scu-num"
                >
                  <span>容量 {room.capacity || '--'} 座</span>
                  <span>
                    空余 <strong style={{ color: freeCount > 0 ? freeFg : occFg }}>{freeCount}</strong> / 12 节
                  </span>
                </div>

                {/* 1~12 节视觉分段条：上午(1-4) / 下午(5-9) / 晚上(10-12) */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {SESSION_GROUPS.map((grp) => (
                    <div
                      key={grp.key}
                      style={{
                        flex: grp.sessions.length,
                        display: 'grid',
                        gridTemplateColumns: `repeat(${grp.sessions.length}, 1fr)`,
                        gap: 3,
                      }}
                    >
                      {grp.sessions.map((s) => {
                        const isOcc = occupied.includes(s)
                        const isTarget = activeTargetSessions.includes(s)
                        return (
                          <div
                            key={s}
                            title={`${grp.label}第 ${s} 节：${isOcc ? '占用' : '空闲'}`}
                            className="scu-num"
                            style={{
                              height: 22,
                              borderRadius: 5,
                              fontSize: 11,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              fontWeight: isTarget ? 700 : 500,
                              background: isOcc ? occBg : freeBg,
                              color: isOcc ? occFg : freeFg,
                              border: isTarget ? '1px solid currentColor' : '1px solid transparent',
                              boxSizing: 'border-box',
                            }}
                          >
                            {s}
                          </div>
                        )
                      })}
                    </div>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* 教室全天节次明细弹窗 */}
      <Modal open={Boolean(activeRoom)} onClose={() => setActiveRoom(null)} title={activeRoom?.name || '教室详情'}>
        {activeRoom && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <span className="scu-badge scu-num">容量 {activeRoom.capacity || '--'} 座</span>
              <span className={`scu-badge ${activeRoom.hasAirConditioner ? 'scu-badge--blue' : ''}`}>
                {activeRoom.hasAirConditioner ? '配有空调' : '无空调标注'}
              </span>
              <span className={`scu-badge ${activeRoom.isFreeAllDay ? 'scu-badge--green' : ''} scu-num`}>
                {activeRoom.isFreeAllDay
                  ? '全天 1~12 节无课'
                  : `全天空闲 ${Math.max(0, 12 - activeRoomOccupied.length)} / 12 节`}
              </span>
              {activeRoom.consecutiveFreeSessions > 0 && (
                <span className="scu-badge scu-badge--green scu-num">
                  连续空闲 {activeRoom.consecutiveFreeSessions} 节
                </span>
              )}
            </div>

            {activeRoom.remark && (
              <div
                className="scu-card--flat"
                style={{ padding: '8px 12px', borderRadius: 'var(--scu-radius-md)', fontSize: 12, color: 'var(--scu-text-sub)' }}
              >
                教室备注：{activeRoom.remark}
              </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {SESSION_GROUPS.map((grp) => (
                <div key={grp.key}>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--scu-text-sub)', marginBottom: 6 }}>
                    {grp.label}（第 {grp.sessions[0]}-{grp.sessions[grp.sessions.length - 1]} 节）
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 7 }}>
                    {grp.sessions.map((s) => {
                      const t = currentTimetable[s - 1]
                      if (!t) return null
                      const isOcc = activeRoomOccupied.includes(s)
                      return (
                        <div
                          key={s}
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            padding: '8px 10px',
                            borderRadius: 'var(--scu-radius-md)',
                            fontSize: 12,
                            background: isOcc ? occBg : freeBg,
                          }}
                        >
                          <span className="scu-num" style={{ color: 'var(--scu-text)' }}>
                            第 {t.session} 节 <span style={{ color: 'var(--scu-text-sub)', marginLeft: 4 }}>{t.start}-{t.end}</span>
                          </span>
                          <span style={{ fontWeight: 600, color: isOcc ? occFg : freeFg }}>
                            {isOcc ? '占用' : '空闲'}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
