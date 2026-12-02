import React, { useState, useEffect, useCallback } from 'react'
import { apiFetch } from '../api.js'
import { getOfficialScuTimetable } from '../utils.js'
import { RefreshIcon, SnowflakeIcon, SearchIcon, LibraryIcon } from '../icons.jsx'
import { Modal, SkeletonCards, ErrorBanner, EmptyState } from '../components/UiPrimitives.jsx'

const BUILDINGS_BY_CAMPUS = {
  '03': [
    { code: '301', name: '一教 A 座' },
    { code: '302', name: '一教 B 座' },
    { code: '303', name: '一教 C 座' },
    { code: '304', name: '一教 D 座' },
    { code: '305', name: '综合楼 B 座' },
    { code: '306', name: '综合楼 C 座' },
  ],
  '01': [
    { code: '104', name: '基教楼 A 座' },
    { code: '105', name: '基教楼 C 座' },
    { code: '101', name: '一教' },
    { code: '102', name: '二教' },
    { code: '103', name: '三教' },
  ],
  '02': [
    { code: '201', name: '九教' },
    { code: '202', name: '十教' },
    { code: '203', name: '八教' },
  ],
}

export function ClassroomsView({ onRequireLogin }) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [campus, setCampus] = useState('03')
  const [building, setBuilding] = useState('301')
  const todayStr = new Date().toISOString().slice(0, 10)
  const [selectedDate, setSelectedDate] = useState(todayStr)
  const [selectedSession, setSelectedSession] = useState(0)
  const [selectedTimeSlot, setSelectedTimeSlot] = useState('all')
  const [filterMode, setFilterMode] = useState('ALL')
  const [searchKw, setSearchKw] = useState('')
  const [data, setData] = useState({ classrooms: [], buildings: [], targetSessions: [], timetable: [] })
  const [activeRoom, setActiveRoom] = useState(null)

  const fetchClassrooms = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const q = new URLSearchParams({ campus, building, date: selectedDate })
      if (selectedSession > 0) q.set('session', String(selectedSession))
      else if (selectedTimeSlot !== 'all') q.set('timeSlot', selectedTimeSlot)

      const resp = await apiFetch(`/api/classrooms/free?${q.toString()}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取自习室数据失败')
      setData(d)
    } catch (e) {
      setError(e.message || '查询空闲教室失败')
    } finally {
      setLoading(false)
    }
  }, [campus, building, selectedDate, selectedSession, selectedTimeSlot, onRequireLogin])

  useEffect(() => {
    fetchClassrooms()
  }, [fetchClassrooms])

  const handleCampusChange = (c) => {
    setCampus(c)
    setBuilding(c === '03' ? '301' : c === '01' ? '104' : '201')
  }

  const getRelDate = (offset) => {
    const d = new Date()
    d.setDate(d.getDate() + offset)
    return d.toISOString().slice(0, 10)
  }

  const buildingList = data.buildings?.length
    ? data.buildings.map((b) => ({ code: b.code || b.id, name: b.name }))
    : BUILDINGS_BY_CAMPUS[campus] || []

  const allRooms = data.classrooms || []
  const filteredRooms = allRooms.filter((r) => {
    if (filterMode === 'TARGET_FREE' && !r.isTargetFree) return false
    if (filterMode === 'FREE_ALL_DAY' && !r.isFreeAllDay) return false
    if (filterMode === 'HAS_AC' && !r.hasAirConditioner) return false
    if (searchKw && !r.name.toLowerCase().includes(searchKw.toLowerCase().trim())) return false
    return true
  })

  const currentTimetable = data.timetable?.length === 12 ? data.timetable : getOfficialScuTimetable(campus)
  const activeTargetSessions = data.targetSessions || (selectedSession > 0 ? [selectedSession] : [])

  return (
    <div className="scu-fade-in">
      <div className="scu-card" style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="scu-seg">
              {[
                { code: '03', label: '江安校区' },
                { code: '01', label: '望江校区' },
                { code: '02', label: '华西校区' },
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

            <div className="scu-seg">
              {[
                { val: todayStr, label: '今天' },
                { val: getRelDate(1), label: '明天' },
                { val: getRelDate(2), label: '后天' },
              ].map((d) => (
                <button
                  key={d.val}
                  type="button"
                  className={`scu-seg-btn ${selectedDate === d.val ? 'is-active' : ''}`}
                  onClick={() => setSelectedDate(d.val)}
                >
                  {d.label}
                </button>
              ))}
            </div>
            <input
              type="date"
              className="scu-input"
              style={{ width: 140, padding: '5px 9px' }}
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
            />
          </div>

          <button type="button" className="scu-btn" onClick={fetchClassrooms} disabled={loading}>
            <RefreshIcon size={13} className={loading ? 'scu-spin' : ''} /> 刷新
          </button>
        </div>

        {/* 教学楼选择 */}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
          {buildingList.map((b) => (
            <button
              key={b.code}
              type="button"
              className={`scu-seg-btn ${building === b.code ? 'is-active' : ''}`}
              style={{
                border: '1px solid var(--scu-border)',
                background: building === b.code ? 'var(--scu-text)' : 'transparent',
                color: building === b.code ? 'var(--dsw-alias-bg, #fff)' : 'var(--scu-text-sub)',
              }}
              onClick={() => setBuilding(b.code)}
            >
              {b.name}
            </button>
          ))}
        </div>

        {/* 时段与小节筛选 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="scu-seg">
              {[
                { key: 'all', label: '全天' },
                { key: 'morning', label: '上午 (1-4)' },
                { key: 'afternoon', label: '下午 (5-9)' },
                { key: 'evening', label: '晚上 (10-12)' },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`scu-seg-btn ${selectedSession === 0 && selectedTimeSlot === t.key ? 'is-active' : ''}`}
                  onClick={() => { setSelectedSession(0); setSelectedTimeSlot(t.key) }}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <select
              className="scu-select"
              style={{ width: 175, padding: '5px 10px' }}
              value={selectedSession}
              onChange={(e) => setSelectedSession(Number(e.target.value))}
            >
              <option value={0}>按大时段筛选</option>
              {currentTimetable.map((t) => (
                <option key={t.session} value={t.session}>
                  第 {t.session} 节 ({t.start}-{t.end})
                </option>
              ))}
            </select>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="scu-seg">
              {[
                { key: 'ALL', label: `全部 (${allRooms.length})` },
                { key: 'TARGET_FREE', label: `当前空闲 (${allRooms.filter((r) => r.isTargetFree).length})` },
                { key: 'FREE_ALL_DAY', label: `全天空闲 (${allRooms.filter((r) => r.isFreeAllDay).length})` },
                { key: 'HAS_AC', label: `带空调 (${allRooms.filter((r) => r.hasAirConditioner).length})` },
              ].map((f) => (
                <button
                  key={f.key}
                  type="button"
                  className={`scu-seg-btn ${filterMode === f.key ? 'is-active' : ''}`}
                  onClick={() => setFilterMode(f.key)}
                >
                  {f.label}
                </button>
              ))}
            </div>
            <div style={{ position: 'relative', width: 150 }}>
              <SearchIcon size={13} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--scu-text-sub)' }} />
              <input
                className="scu-input"
                style={{ paddingLeft: 28, paddingTop: 5, paddingBottom: 5 }}
                placeholder="搜教室号..."
                value={searchKw}
                onChange={(e) => setSearchKw(e.target.value)}
              />
            </div>
          </div>
        </div>
      </div>

      <ErrorBanner message={error} onRetry={fetchClassrooms} />

      {loading ? (
        <SkeletonCards count={6} height={116} />
      ) : filteredRooms.length === 0 ? (
        <EmptyState icon={<LibraryIcon size={28} />} title="暂无匹配的空闲教室" subtitle="请尝试切换教学楼、日期或放宽筛选条件" />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12 }}>
          {filteredRooms.map((room, idx) => {
            const occupied = room.occupiedSessions || []
            return (
              <div
                key={room.name || idx}
                className="scu-card scu-card--interactive"
                onClick={() => setActiveRoom(room)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <div style={{ fontSize: 15, fontWeight: 600 }}>{room.name}</div>
                  <div style={{ display: 'flex', gap: 5 }}>
                    {room.hasAirConditioner && (
                      <span className="scu-badge scu-badge--blue" title="配有空调">
                        <SnowflakeIcon size={10} /> 空调
                      </span>
                    )}
                    <span className={`scu-badge ${room.isTargetFree ? 'scu-badge--green' : 'scu-badge--amber'}`}>
                      {room.isTargetFree ? '空闲' : '部分占用'}
                    </span>
                  </div>
                </div>

                <div style={{ fontSize: 11, color: 'var(--scu-text-sub)', marginBottom: 10 }} className="scu-num">
                  座位容量 {room.capacity || '--'} · 空余节数 {12 - occupied.length}/12
                </div>

                {/* 1~12 节可视化条 */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(12, 1fr)', gap: 3 }}>
                  {Array.from({ length: 12 }, (_, i) => i + 1).map((s) => {
                    const isOcc = occupied.includes(s)
                    const isTarget = activeTargetSessions.includes(s)
                    return (
                      <div
                        key={s}
                        title={`第 ${s} 节：${isOcc ? '有课' : '空闲'}`}
                        style={{
                          height: 18,
                          borderRadius: 4,
                          fontSize: 9,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontWeight: isTarget ? 700 : 500,
                          background: isOcc
                            ? 'rgba(239, 68, 68, 0.16)'
                            : 'rgba(16, 185, 129, 0.16)',
                          color: isOcc ? 'var(--scu-red)' : 'var(--scu-green)',
                          border: isTarget ? '1px solid currentColor' : '1px solid transparent',
                        }}
                      >
                        {s}
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      )}

      <Modal open={Boolean(activeRoom)} onClose={() => setActiveRoom(null)} title={activeRoom?.name || '教室详情'}>
        {activeRoom && (
          <div>
            <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
              <span className="scu-badge">容量: {activeRoom.capacity || '--'} 座</span>
              <span className="scu-badge">{activeRoom.hasAirConditioner ? '有空调' : '无空调'}</span>
              <span className={`scu-badge ${activeRoom.isFreeAllDay ? 'scu-badge--green' : ''}`}>
                {activeRoom.isFreeAllDay ? '全天 1~12 节无课' : `全天空闲 ${12 - (activeRoom.occupiedSessions?.length || 0)} 节`}
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              {currentTimetable.map((t) => {
                const isOcc = (activeRoom.occupiedSessions || []).includes(t.session)
                return (
                  <div
                    key={t.session}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '8px 10px',
                      borderRadius: 8,
                      fontSize: 12,
                      background: isOcc ? 'rgba(239, 68, 68, 0.08)' : 'rgba(16, 185, 129, 0.08)',
                    }}
                  >
                    <span className="scu-num">
                      第{t.session}节 ({t.start}-{t.end})
                    </span>
                    <span style={{ fontWeight: 600, color: isOcc ? 'var(--scu-red)' : 'var(--scu-green)' }}>
                      {isOcc ? '占用' : '空闲'}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
