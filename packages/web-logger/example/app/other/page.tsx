import Link from 'next/link'

export default function Other() {
  return (
    <div>
      <h1>Another page</h1>
      <p>Moving here and back is recorded as navigation breadcrumbs.</p>
      <Link href="/">Back</Link>
    </div>
  )
}
