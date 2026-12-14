import React from 'react'
import { createRoot } from 'react-dom/client'
import { ScuMainView } from './index.jsx'

const container = document.getElementById('root')
if (container) {
  const root = createRoot(container)
  root.render(<ScuMainView />)
}
