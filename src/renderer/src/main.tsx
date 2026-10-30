import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles/global.css'
import { useEditor } from './state/store'

// Solo in sviluppo: lo store a portata di mano per i collaudi automatici.
if (import.meta.env.DEV) (window as unknown as { __editor: typeof useEditor }).__editor = useEditor

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
