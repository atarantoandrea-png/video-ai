import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles/global.css'
import { useEditor } from './state/store'
import { compositor } from './preview/Compositor'

// Solo in sviluppo: lo store a portata di mano per i collaudi automatici.
if (import.meta.env.DEV) Object.assign(window, { __editor: useEditor, __compositor: compositor })

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
