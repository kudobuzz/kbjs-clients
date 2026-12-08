import { Logging } from './logging'

export const metadata = { title: 'web-logger example' }

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 720, margin: '32px auto', padding: '0 16px' }}>
        <Logging />
        {children}
      </body>
    </html>
  )
}
