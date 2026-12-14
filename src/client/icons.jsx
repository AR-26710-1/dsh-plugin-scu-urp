import React from 'react'

function createIcon(paths = [], circles = [], lines = [], rects = []) {
  return function SvgIcon({ size = 16, style, className, strokeWidth = 1.8 }) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle', ...style }}
      >
        {paths.map((d, i) => <path key={`p${i}`} d={d} />)}
        {circles.map((c, i) => <circle key={`c${i}`} cx={c.cx} cy={c.cy} r={c.r} />)}
        {lines.map((l, i) => <line key={`l${i}`} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} />)}
        {rects.map((r, i) => <rect key={`r${i}`} x={r.x} y={r.y} width={r.w} height={r.h} rx={r.rx || 0} />)}
      </svg>
    )
  }
}

export function ScuIcon({ size = 18, style }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle', ...style }}
    >
      <path d="M22 10v6" />
      <path d="M2 10l10-5 10 5-10 5z" />
      <path d="M6 12v5c3 3 9 3 12 0v-5" />
    </svg>
  )
}

export const CalendarIcon = createIcon([], [], [{ x1: 16, y1: 2, x2: 16, y2: 6 }, { x1: 8, y1: 2, x2: 8, y2: 6 }, { x1: 3, y1: 10, x2: 21, y2: 10 }], [{ x: 3, y: 4, w: 18, h: 18, rx: 2 }])
export const ChartIcon = createIcon([], [], [{ x1: 18, y1: 20, x2: 18, y2: 10 }, { x1: 12, y1: 20, x2: 12, y2: 4 }, { x1: 6, y1: 20, x2: 6, y2: 14 }, { x1: 3, y1: 20, x2: 21, y2: 20 }])
export const FileTextIcon = createIcon(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M16 13H8', 'M16 17H8', 'M10 9H8'])
export const SettingsIcon = createIcon(
  ['M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z'],
  [{ cx: 12, cy: 12, r: 3 }]
)
export const RefreshIcon = createIcon(['M23 4v6h-6', 'M1 20v-6h6', 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15'])
export const GridIcon = createIcon([], [], [], [{ x: 3, y: 3, w: 7, h: 7, rx: 1.5 }, { x: 14, y: 3, w: 7, h: 7, rx: 1.5 }, { x: 14, y: 14, w: 7, h: 7, rx: 1.5 }, { x: 3, y: 14, w: 7, h: 7, rx: 1.5 }])
export const ListIcon = createIcon([], [], [{ x1: 8, y1: 6, x2: 21, y2: 6 }, { x1: 8, y1: 12, x2: 21, y2: 12 }, { x1: 8, y1: 18, x2: 21, y2: 18 }, { x1: 3, y1: 6, x2: 3.01, y2: 6 }, { x1: 3, y1: 12, x2: 3.01, y2: 12 }, { x1: 3, y1: 18, x2: 3.01, y2: 18 }])
export const MapPinIcon = createIcon(['M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z'], [{ cx: 12, cy: 10, r: 3 }])
export const UserIcon = createIcon(['M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2'], [{ cx: 12, cy: 7, r: 4 }])
export const ClockIcon = createIcon([], [{ cx: 12, cy: 12, r: 10 }], [{ x1: 12, y1: 6, x2: 12, y2: 12 }, { x1: 12, y1: 12, x2: 16, y2: 14 }])
export const DownloadIcon = createIcon(['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'])
export const CheckCircleIcon = createIcon(['M22 11.08V12a10 10 0 1 1-5.93-9.14', 'M22 4L12 14.01l-3-3'])
export const LibraryIcon = createIcon(['M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z'], [], [{ x1: 12, y1: 6, x2: 12, y2: 14 }])
export const UsersIcon = createIcon(['M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2', 'M23 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'], [{ cx: 9, cy: 7, r: 4 }])
export const SnowflakeIcon = createIcon([], [], [{ x1: 12, y1: 2, x2: 12, y2: 22 }, { x1: 2, y1: 12, x2: 22, y2: 12 }, { x1: 4.93, y1: 4.93, x2: 19.07, y2: 19.07 }, { x1: 19.07, y1: 4.93, x2: 4.93, y2: 19.07 }])
export const ExternalLinkIcon = createIcon(['M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6', 'M15 3h6v6'], [], [{ x1: 10, y1: 14, x2: 21, y2: 3 }])
export const ShieldIcon = createIcon(['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z'])
export const QrCodeIcon = createIcon(['M3 7V5a2 2 0 0 1 2-2h2', 'M17 3h2a2 2 0 0 1 2 2v2', 'M21 17v2a2 2 0 0 1-2 2h-2', 'M7 21H5a2 2 0 0 1-2-2v-2'], [], [], [{ x: 7, y: 7, w: 10, h: 10, rx: 1 }])
export const SearchIcon = createIcon(['M21 21l-4.35-4.35'], [{ cx: 11, cy: 11, r: 8 }])
export const CheckSquareIcon = createIcon(['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'])
export const SquareIcon = createIcon([], [], [], [{ x: 3, y: 3, w: 18, h: 18, rx: 2 }])
export const TrashIcon = createIcon(['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'])
export const PlusIcon = createIcon([], [], [{ x1: 12, y1: 5, x2: 12, y2: 19 }, { x1: 5, y1: 12, x2: 19, y2: 12 }])
export const EditIcon = createIcon(['M12 20h9', 'M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z'])
export const CompassIcon = createIcon(['M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm4.24 6.76l-1.48 4.24a1 1 0 0 1-.52.52l-4.24 1.48a.25.25 0 0 1-.32-.32l1.48-4.24a1 1 0 0 1 .52-.52l4.24-1.48a.25.25 0 0 1 .32.32z'])
export const ZapIcon = createIcon(['M13 2L3 14h9l-1 8 10-12h-9l1-8z'])
export const KeyIcon = createIcon(['M21 2l-2 2m-1.5 1.5L14 9l-1.5-1.5a6 6 0 1 0-2.5 7.5L2 23l4-1 1-4 3-1 2 2 8-8z'])
export const EyeIcon = createIcon(['M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z'], [{ cx: 12, cy: 12, r: 3 }])
export const EyeOffIcon = createIcon(['M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24'], [], [{ x1: 1, y1: 1, x2: 23, y2: 23 }])
export const ArrowLeftIcon = createIcon(['M19 12H5', 'M12 19l-7-7 7-7'])
export const ChevronRightIcon = createIcon(['M9 18l6-6-6-6'])
export const ChevronUpIcon = createIcon([], [], [{ x1: 18, y1: 15, x2: 12, y2: 9 }, { x1: 12, y1: 9, x2: 6, y2: 15 }])
export const ChevronDownIcon = createIcon([], [], [{ x1: 6, y1: 9, x2: 12, y2: 15 }, { x1: 12, y1: 15, x2: 18, y2: 9 }])
export const CreditCardIcon = createIcon(['M1 10h22'], [], [], [{ x: 1, y: 4, w: 22, h: 16, rx: 2 }])
export const WifiIcon = createIcon(['M5 12.55a11 11 0 0 1 14.08 0', 'M1.42 9a16 16 0 0 1 21.16 0', 'M8.53 16.11a6 6 0 0 1 6.95 0'], [{ cx: 12, cy: 20, r: 1 }])
export const TruckIcon = createIcon(['M1 3h15v13H1z', 'M16 8h4l3 3v5h-7V8z'], [{ cx: 5.5, cy: 18.5, r: 2.5 }, { cx: 18.5, cy: 18.5, r: 2.5 }])
export const BookOpenIcon = createIcon(['M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z', 'M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z'])
export const XIcon = createIcon([], [], [{ x1: 18, y1: 6, x2: 6, y2: 18 }, { x1: 6, y1: 6, x2: 18, y2: 18 }])
export const CrosshairIcon = createIcon(['M12 2v4', 'M12 18v4', 'M2 12h4', 'M18 12h4'], [{ cx: 12, cy: 12, r: 10 }, { cx: 12, cy: 12, r: 3 }])
export const PlayIcon = createIcon(['M5 3l14 9-14 9V3z'])
export const SquareStopIcon = createIcon([], [], [], [{ x: 4, y: 4, w: 16, h: 16, rx: 2 }])
export const AlertTriangleIcon = createIcon(['M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z'], [], [{ x1: 12, y1: 9, x2: 12, y2: 13 }, { x1: 12, y1: 17, x2: 12.01, y2: 17 }])
export const InfoIcon = createIcon([], [{ cx: 12, cy: 12, r: 10 }], [{ x1: 12, y1: 16, x2: 12, y2: 12 }, { x1: 12, y1: 8, x2: 12.01, y2: 8 }])
export const TerminalIcon = createIcon(['M4 17l6-6-6-6'], [], [{ x1: 12, y1: 19, x2: 20, y2: 19 }])
export const AwardIcon = createIcon(['M12 15a7 7 0 1 0 0-14 7 7 0 0 0 0 14z', 'M8.21 13.89L7 23l5-3 5 3-1.21-9.12'])
export const TrendingUpIcon = createIcon(['M23 6l-9.5 9.5-5-5L1 18'], [], [{ x1: 17, y1: 6, x2: 23, y2: 6 }, { x1: 23, y1: 6, x2: 23, y2: 12 }])
export const SmartphoneIcon = createIcon([], [], [{ x1: 12, y1: 18, x2: 12.01, y2: 18 }], [{ x: 5, y: 2, w: 14, h: 20, rx: 2 }])
export const SunIcon = createIcon(
  [],
  [{ cx: 12, cy: 12, r: 4 }],
  [
    { x1: 12, y1: 2, x2: 12, y2: 4 },
    { x1: 12, y1: 20, x2: 12, y2: 22 },
    { x1: 4.93, y1: 4.93, x2: 6.34, y2: 6.34 },
    { x1: 17.66, y1: 17.66, x2: 19.07, y2: 19.07 },
    { x1: 2, y1: 12, x2: 4, y2: 12 },
    { x1: 20, y1: 12, x2: 22, y2: 12 },
    { x1: 6.34, y1: 17.66, x2: 4.93, y2: 19.07 },
    { x1: 19.07, y1: 4.93, x2: 17.66, y2: 6.34 },
  ]
)
export const MoonIcon = createIcon(['M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z'])
export const MonitorIcon = createIcon([], [], [{ x1: 8, y1: 21, x2: 16, y2: 21 }, { x1: 12, y1: 17, x2: 12, y2: 21 }], [{ x: 2, y: 3, w: 20, h: 14, rx: 2 }])
export const CopyIcon = createIcon(['M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'], [], [], [{ x: 9, y: 9, w: 13, h: 13, rx: 2 }])
export const CheckIcon = createIcon(['M20 6L9 17l-5-5'])
