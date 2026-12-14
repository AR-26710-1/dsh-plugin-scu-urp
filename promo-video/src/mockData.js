// 高保真、100% 脱敏的四川大学教务与校园微服务演示数据

export function createMockDatabase() {
  // 动态待办列表（初始保持清空，以便演示 Agent 一句话添加后《编译原理》卡片实时亮起 1待办 角标）
  let todos = []

  // 生成开学第一周周一（固定让当前处于第 10 教学周，周三视觉重心最饱满）
  const now = new Date()
  const dayOffset = (now.getDay() + 6) % 7 // 距本周一的天数
  const thisMonday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayOffset)
  const firstMonday = new Date(thisMonday.getTime() - 9 * 7 * 24 * 60 * 60 * 1000)
  const fmtDate = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const firstMondayDate = fmtDate(firstMonday)

  const schedule = {
    termName: '2026-2027学年秋',
    studentName: '林星遥',
    username: '2024141460***',
    firstMondayDate,
    totalCourses: 10,
    courses: [
      {
        code: '311042040',
        seqNo: '01',
        name: '编译原理',
        credit: 4.0,
        property: '必修',
        teacher: '陈志远',
        schedules: [
          {
            day: 1,
            startSession: 1,
            continuingSessions: 2,
            campus: '江安',
            building: '一教A座',
            classroom: 'A204',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
          {
            day: 3,
            startSession: 3,
            continuingSessions: 2,
            campus: '江安',
            building: '一教A座',
            classroom: 'A204',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
        ],
      },
      {
        code: '311038040',
        seqNo: '02',
        name: '操作系统',
        credit: 4.0,
        property: '必修',
        teacher: '周明轩',
        schedules: [
          {
            day: 1,
            startSession: 5,
            continuingSessions: 2,
            campus: '江安',
            building: '综合楼B座',
            classroom: 'B305',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
          {
            day: 4,
            startSession: 1,
            continuingSessions: 2,
            campus: '江安',
            building: '综合楼B座',
            classroom: 'B305',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
        ],
      },
      {
        code: '311051035',
        seqNo: '01',
        name: '计算机网络',
        credit: 3.5,
        property: '必修',
        teacher: '林婉清',
        schedules: [
          {
            day: 2,
            startSession: 1,
            continuingSessions: 2,
            campus: '江安',
            building: '一教B座',
            classroom: 'B108',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
          {
            day: 4,
            startSession: 5,
            continuingSessions: 2,
            campus: '江安',
            building: '一教B座',
            classroom: 'B108',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
        ],
      },
      {
        code: '311069030',
        seqNo: '01',
        name: '深度学习导论',
        credit: 3.0,
        property: '必修',
        teacher: '沈景行',
        schedules: [
          {
            day: 2,
            startSession: 5,
            continuingSessions: 3,
            campus: '江安',
            building: '二基楼B座',
            classroom: 'B412',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
        ],
      },
      {
        code: '311074030',
        seqNo: '01',
        name: '分布式系统',
        credit: 3.0,
        property: '选修',
        teacher: '赵启明',
        schedules: [
          {
            day: 3,
            startSession: 5,
            continuingSessions: 2,
            campus: '江安',
            building: '一教C座',
            classroom: 'C302',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
        ],
      },
      {
        code: '311082020',
        seqNo: '03',
        name: '软件工程实践',
        credit: 2.0,
        property: '必修',
        teacher: '许嘉禾',
        schedules: [
          {
            day: 5,
            startSession: 1,
            continuingSessions: 2,
            campus: '望江',
            building: '基教楼A座',
            classroom: 'A315',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
        ],
      },
      {
        code: '104012010',
        seqNo: '12',
        name: '大学体育(羽毛球)',
        credit: 1.0,
        property: '必修',
        teacher: '李健',
        schedules: [
          {
            day: 5,
            startSession: 5,
            continuingSessions: 2,
            campus: '江安',
            building: '江安体育馆',
            classroom: '主馆3号场',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
        ],
      },
      {
        code: '902011020',
        seqNo: '04',
        name: '人工智能前沿研讨',
        credit: 2.0,
        property: '选修',
        teacher: '吴清源',
        schedules: [
          {
            day: 2,
            startSession: 10,
            continuingSessions: 2,
            campus: '江安',
            building: '文科楼一区',
            classroom: '318研讨室',
            weekDescription: '1-16周',
            weeks: Array.from({ length: 16 }, (_, i) => i + 1),
          },
        ],
      },
      {
        code: '999001010',
        seqNo: '01',
        name: '学术规范与论文写作 (慕课)',
        credit: 1.0,
        property: '选修',
        teacher: '教务通识团队',
        schedules: [],
      },
    ],
  }

  const gradesList = [
    // 2025-2026 春
    { term: '2025-2026学年春', code: '311021040', name: '算法设计与分析', credit: 4.0, property: '必修', isRequired: true, score: 95, gradeLevel: 'A', gpa: 4.0 },
    { term: '2025-2026学年春', code: '311025040', name: '计算机组成原理', credit: 4.0, property: '必修', isRequired: true, score: 93, gradeLevel: 'A', gpa: 4.0 },
    { term: '2025-2026学年春', code: '311029035', name: '数据库系统原理', credit: 3.5, property: '必修', isRequired: true, score: 91, gradeLevel: 'A', gpa: 4.0 },
    { term: '2025-2026学年春', code: '201041030', name: '概率论与数理统计', credit: 3.0, property: '必修', isRequired: true, score: 92, gradeLevel: 'A', gpa: 4.0 },
    { term: '2025-2026学年春', code: '311088020', name: '机器学习实战', credit: 2.0, property: '选修', isRequired: false, score: 94, gradeLevel: 'A', gpa: 4.0 },
    // 2025-2026 秋
    { term: '2025-2026学年秋', code: '311015040', name: '数据结构与算法', credit: 4.0, property: '必修', isRequired: true, score: 94, gradeLevel: 'A', gpa: 4.0 },
    { term: '2025-2026学年秋', code: '311018035', name: '数字逻辑设计', credit: 3.5, property: '必修', isRequired: true, score: 89, gradeLevel: 'A-', gpa: 3.7 },
    { term: '2025-2026学年秋', code: '201032040', name: '离散数学', credit: 4.0, property: '必修', isRequired: true, score: 91, gradeLevel: 'A', gpa: 4.0 },
    { term: '2025-2026学年秋', code: '101022030', name: '大学英语(四)', credit: 3.0, property: '必修', isRequired: true, score: 88, gradeLevel: 'A-', gpa: 3.7 },
    { term: '2025-2026学年秋', code: '901015020', name: '巴蜀文化与美学', credit: 2.0, property: '选修', isRequired: false, score: 86, gradeLevel: 'A-', gpa: 3.7 },
    // 2024-2025 春
    { term: '2024-2025学年春', code: '201012050', name: '微积分(Ⅰ)-2', credit: 5.0, property: '必修', isRequired: true, score: 90, gradeLevel: 'A', gpa: 4.0 },
    { term: '2024-2025学年春', code: '202012040', name: '大学物理(理工)-2', credit: 4.0, property: '必修', isRequired: true, score: 87, gradeLevel: 'A-', gpa: 3.7 },
    { term: '2024-2025学年春', code: '311009035', name: '面向对象程序设计(C++)', credit: 3.5, property: '必修', isRequired: true, score: 93, gradeLevel: 'A', gpa: 4.0 },
    { term: '2024-2025学年春', code: '201025030', name: '线性代数', credit: 3.0, property: '必修', isRequired: true, score: 91, gradeLevel: 'A', gpa: 4.0 },
    { term: '2024-2025学年春', code: '901048020', name: '科技写作与表达', credit: 2.0, property: '选修', isRequired: false, score: 84, gradeLevel: 'B+', gpa: 3.3 },
    // 2024-2025 秋
    { term: '2024-2025学年秋', code: '201011050', name: '微积分(Ⅰ)-1', credit: 5.0, property: '必修', isRequired: true, score: 86, gradeLevel: 'A-', gpa: 3.7 },
    { term: '2024-2025学年秋', code: '311001030', name: '高级语言程序设计', credit: 3.0, property: '必修', isRequired: true, score: 92, gradeLevel: 'A', gpa: 4.0 },
    { term: '2024-2025学年秋', code: '202011040', name: '大学物理(理工)-1', credit: 4.0, property: '必修', isRequired: true, score: 83, gradeLevel: 'B+', gpa: 3.3 },
    { term: '2024-2025学年秋', code: '101011030', name: '大学英语(三)', credit: 3.0, property: '必修', isRequired: true, score: 85, gradeLevel: 'A-', gpa: 3.7 },
    { term: '2024-2025学年秋', code: '902003020', name: '心理学与生活', credit: 2.0, property: '选修', isRequired: false, score: 82, gradeLevel: 'B+', gpa: 3.3 },
  ]

  // 精确计算统计数据
  const calcStats = (list) => {
    let cred = 0, sSum = 0, gSum = 0
    list.forEach((g) => {
      cred += g.credit
      sSum += g.score * g.credit
      gSum += g.gpa * g.credit
    })
    return {
      count: list.length,
      credit: Number(cred.toFixed(1)),
      avgScore: Number((sSum / cred).toFixed(2)),
      gpa: Number((gSum / cred).toFixed(2)),
    }
  }
  const allStat = calcStats(gradesList)
  const reqStat = calcStats(gradesList.filter((g) => g.isRequired))

  const termOrder = ['2024-2025学年秋', '2024-2025学年春', '2025-2026学年秋', '2025-2026学年春']
  const termStats = termOrder.map((term) => {
    const items = gradesList.filter((g) => g.term === term)
    const st = calcStats(items)
    return { term, gpa: st.gpa, avgScore: st.avgScore, credits: st.credit, courses: st.count }
  })

  const grades = {
    overallGpa: allStat.gpa,
    overallAvgScore: allStat.avgScore,
    totalCredit: allStat.credit,
    totalCourses: allStat.count,
    requiredGpa: reqStat.gpa,
    requiredAvgScore: reqStat.avgScore,
    requiredCredit: reqStat.credit,
    requiredCourses: reqStat.count,
    termStats,
    grades: gradesList,
  }

  const studyPlan = {
    programName: '2024级计算机科学与技术（拔尖创新班）培养方案',
    college: '计算机学院',
    major: '计算机科学与技术',
    grade: '2024级',
    requiredTotalCredits: 165.0,
    completedCredits: 104.5,
    inProgressCredits: 22.5,
    baseStats: {
      overallGpa: allStat.gpa,
      overallAvgScore: allStat.avgScore,
      requiredGpa: reqStat.gpa,
      requiredAvgScore: reqStat.avgScore,
    },
    inProgressCourses: [
      { id: 'ip-1', code: '311042040', name: '编译原理', credit: 4.0, isRequired: true, property: '必修', status: 'IN_PROGRESS', score: 84, term: '2026-2027秋' },
      { id: 'ip-2', code: '311038040', name: '操作系统', credit: 4.0, isRequired: true, property: '必修', status: 'IN_PROGRESS', score: 85, term: '2026-2027秋' },
      { id: 'ip-3', code: '311051035', name: '计算机网络', credit: 3.5, isRequired: true, property: '必修', status: 'IN_PROGRESS', score: 85, term: '2026-2027秋' },
      { id: 'ip-4', code: '311069030', name: '深度学习导论', credit: 3.0, isRequired: true, property: '必修', status: 'IN_PROGRESS', score: 86, term: '2026-2027秋' },
      { id: 'ip-5', code: '311074030', name: '分布式系统', credit: 3.0, isRequired: false, property: '选修', status: 'IN_PROGRESS', score: 85, term: '2026-2027秋' },
    ],
    pendingCourses: [
      { id: 'pd-1', code: '311091035', name: '计算机体系结构', credit: 3.5, isRequired: true, property: '必修', status: 'PENDING', score: 85, term: '大三春' },
      { id: 'pd-2', code: '311095030', name: '信息安全基础', credit: 3.0, isRequired: true, property: '必修', status: 'PENDING', score: 85, term: '大三春' },
      { id: 'pd-3', code: '311099080', name: '毕业设计(论文)', credit: 8.0, isRequired: true, property: '必修', status: 'PENDING', score: 90, term: '大四春' },
    ],
    completedCourses: gradesList.map((g, idx) => ({
      id: `cp-${idx}`,
      code: g.code,
      name: g.name,
      credit: g.credit,
      isRequired: g.isRequired,
      property: g.property,
      status: 'COMPLETED',
      score: g.score,
      gpa: g.gpa,
      term: g.term,
    })),
  }

  const classrooms = {
    campus: '江安校区',
    building: '一教A座',
    queryDate: fmtDate(now),
    teachingWeek: 10,
    dayOfWeek: ['日', '一', '二', '三', '四', '五', '六'][now.getDay()],
    targetLabel: '全天 1~12 节 (江安 08:15 起)',
    targetSessions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    totalClassrooms: 10,
    targetFreeCount: 7,
    freeAllDayCount: 3,
    classrooms: [
      { name: '一教A201', capacity: 120, hasAirConditioner: true, isTargetFree: true, isFreeAllDay: true, consecutiveFreeSessions: 12, sessions: [true, true, true, true, true, true, true, true, true, true, true, true] },
      { name: '一教A205', capacity: 90, hasAirConditioner: true, isTargetFree: true, isFreeAllDay: true, consecutiveFreeSessions: 12, sessions: [true, true, true, true, true, true, true, true, true, true, true, true] },
      { name: '一教A302', capacity: 80, hasAirConditioner: true, isTargetFree: true, isFreeAllDay: false, consecutiveFreeSessions: 8, sessions: [false, false, true, true, true, true, true, true, true, true, false, false] },
      { name: '一教A306', capacity: 150, hasAirConditioner: true, isTargetFree: true, isFreeAllDay: false, consecutiveFreeSessions: 6, sessions: [true, true, false, false, true, true, true, true, true, true, false, false] },
      { name: '一教A401', capacity: 60, hasAirConditioner: true, isTargetFree: true, isFreeAllDay: true, consecutiveFreeSessions: 12, sessions: [true, true, true, true, true, true, true, true, true, true, true, true] },
      { name: '一教A408', capacity: 100, hasAirConditioner: false, isTargetFree: true, isFreeAllDay: false, consecutiveFreeSessions: 5, sessions: [false, false, false, false, true, true, true, true, true, false, true, true] },
      { name: '一教A503', capacity: 72, hasAirConditioner: true, isTargetFree: true, isFreeAllDay: false, consecutiveFreeSessions: 7, sessions: [true, true, true, false, false, true, true, true, true, true, true, true] },
      { name: '一教A506', capacity: 110, hasAirConditioner: true, isTargetFree: false, isFreeAllDay: false, consecutiveFreeSessions: 3, sessions: [false, false, false, false, false, false, true, true, true, false, false, false] },
    ],
  }

  // 生成近 14 天宿舍电费 3 回路历史曲线
  const eleTimeline = []
  const eleDailyUsage = []
  let airStart = 96.8
  let lightStart = 61.4
  const airDrops = [2.4, 1.9, 2.8, 2.2, 1.7, 2.6, 2.1, 1.8, 2.5, 2.0, 1.6, 2.3, 1.9, 0.6]
  const lightDrops = [1.5, 1.3, 1.4, 1.2, 1.6, 1.4, 1.3, 1.2, 1.5, 1.3, 1.4, 1.2, 1.4, 1.55]
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000)
    const ds = fmtDate(d)
    const shortD = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const idx = 13 - i
    const airV = Number(airStart.toFixed(2))
    const lightV = Number(lightStart.toFixed(2))
    const totV = Number((airV + lightV).toFixed(2))
    eleTimeline.push({ date: ds, shortDate: shortD, total: totV, air: airV, light: lightV })
    const used = Number((airDrops[idx] + lightDrops[idx]).toFixed(2))
    eleDailyUsage.push({ date: ds, usedDegrees: used, cost: Number((used * 0.5464).toFixed(2)) })
    airStart -= airDrops[idx]
    lightStart -= lightDrops[idx]
  }
  const latestEle = eleTimeline[eleTimeline.length - 1]
  const electricityStatus = {
    roomDisplay: '江安校区 · 西园12舍 3单元 402室',
    cusName: '林星遥',
    cusNo: '2024141460***',
    air: { balance: latestEle.air, price: 0.5464, status: '正常供电' },
    light: { balance: latestEle.light, price: 0.5464, status: '正常供电' },
    lastUpdated: '刚刚',
  }
  const electricityHistory = {
    days: 14,
    isInsufficient: false,
    timeline: eleTimeline,
    dailyUsage: eleDailyUsage,
    summary: {
      currentTotalDegrees: latestEle.total,
      currentAirDegrees: latestEle.air,
      currentLightDegrees: latestEle.light,
      avgDailyUsage: 3.42,
      totalPeriodUsage: 47.85,
      estimatedDaysLeft: Math.round(latestEle.total / 3.42),
      peakDay: { date: eleDailyUsage[2].date, usedDegrees: eleDailyUsage[2].usedDegrees, cost: eleDailyUsage[2].cost },
    },
  }

  // 一卡通与每日记账数据
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  const dailyAmounts = [26.5, 31.2, 22.8, 38.4, 29.0, 19.6, 34.5, 27.8, 25.4, 41.2, 28.6, 23.9, 32.1, 24.8]
  const cardDailyTrend = []
  const cardDailyList = []
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000)
    const ds = fmtDate(d)
    const shortD = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const amt = dailyAmounts[13 - i]
    const wd = weekdays[d.getDay()]
    cardDailyTrend.push({ date: ds, shortDate: shortD, weekday: wd, amount: amt, count: 3 })
    if (i <= 3) {
      cardDailyList.unshift({
        date: ds,
        weekday: wd,
        totalSpent: amt,
        count: 3,
        rechargeAmt: i === 2 ? 100 : 0,
        records: [
          { id: `rec-${i}-1`, merchant: '江安一餐二楼麻辣香锅', time: '18:16', datetime: `${ds} 18:16`, amount: Number((amt * 0.48).toFixed(2)), balance: '186.50', type: '持卡人消费', userNote: i === 0 ? '和室友拼单' : '' },
          { id: `rec-${i}-2`, merchant: '西园美食广场招牌牛肉面', time: '12:08', datetime: `${ds} 12:08`, amount: Number((amt * 0.36).toFixed(2)), balance: '198.40', type: '持卡人消费', userNote: '' },
          { id: `rec-${i}-3`, merchant: '校园交通车 (江安-望江)', time: '07:45', datetime: `${ds} 07:45`, amount: 4.0, balance: '207.30', type: '交通车刷卡', userNote: '' },
        ],
      })
    }
  }
  const cardStatus = {
    balance: '186.50',
    cardStatus: '正常',
    todaySpent: 24.8,
    totalSpent: 405.8,
    recordCount: 42,
    dateRange: '近30天',
    lastUpdated: '刚刚',
    records: cardDailyList[0].records,
  }
  const cardBookkeeping = {
    balance: '186.50',
    summary: {
      todaySpent: 24.8,
      weekSpent: 138.6,
      monthSpent: 405.8,
      avgDailySpent: 28.98,
      totalRecharge: 300.0,
      totalCount: 42,
      monthCount: 42,
      maxDay: { date: cardDailyTrend[9].date, amount: 41.2, count: 4 },
      maxExpense: { amount: 24.5, merchant: '江安二餐铁板烧', datetime: `${cardDailyTrend[9].date} 18:22` },
    },
    dailyTrend: cardDailyTrend,
    dailyExpenseList: cardDailyList,
  }

  const networkStatus = {
    deviceCount: 2,
    maxDevices: 3,
    canOffline: true,
    lastUpdated: '刚刚',
    devices: [
      { deviceId: 'A483E79B120F', mac: 'A4:83:E7:9B:12:0F', ip: '10.132.48.119', deviceType: 'MacBook Pro (Wi-Fi)' },
      { deviceId: 'FE05A99B39A3', mac: 'FE:05:A9:9B:39:A3', ip: '10.132.51.204', deviceType: 'iPhone 16 Pro' },
    ],
  }

  const exams = {
    exams: [
      { courseName: '编译原理', examTime: '2026-12-28 09:00-11:00', location: '江安一教A座 A204', seatNumber: '18' },
      { courseName: '操作系统', examTime: '2026-12-30 14:30-16:30', location: '江安综合楼B座 B305', seatNumber: '09' },
      { courseName: '计算机网络', examTime: '2027-01-03 09:00-11:00', location: '江安一教B座 B108', seatNumber: '27' },
    ],
  }

  return {
    getTodos: () => todos,
    setTodos: (next) => {
      todos = Array.isArray(next) ? next : []
      return todos
    },
    addTodo: (courseName, title) => {
      const mm = String(now.getMonth() + 1).padStart(2, '0')
      const dd = String(now.getDate()).padStart(2, '0')
      const item = {
        id: 'todo_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        courseName,
        title,
        completed: false,
        createdAt: `${mm}/${dd}`,
      }
      todos = [item, ...todos]
      return item
    },
    schedule,
    grades,
    studyPlan,
    classrooms,
    electricityStatus,
    electricityHistory,
    cardStatus,
    cardBookkeeping,
    networkStatus,
    exams,
  }
}
