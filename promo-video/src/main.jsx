import React from 'react'
import { createRoot } from 'react-dom/client'
import { installMockFetch } from './mockFetch.js'
import { PromoApp } from './PromoApp.jsx'

// 必须在真实插件组件挂载之前注入 Mock 数据层
installMockFetch()

const root = createRoot(document.getElementById('root'))
root.render(<PromoApp />)
