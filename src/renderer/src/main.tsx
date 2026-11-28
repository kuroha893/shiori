import { createRoot } from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './lib/fonts'
import './lib/copy'
import './styles/base.css'
import './styles/library.css'
import './styles/reader.css'
import './styles/conferences.css'
import './styles/tasks.css'
import './styles/room.css'
import './styles/phone.css'
import { api } from './api'
import { App } from './components/App'

document.documentElement.dataset.platform = api.platform

createRoot(document.getElementById('root')!).render(<App />)
