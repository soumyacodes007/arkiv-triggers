import { Suspense } from 'react'
import { CanaryView } from '@/components/CanaryView'

// The rule key is a route param, so it is only known at request time. Reading it inside Suspense lets the
// page shell prerender, and the canary itself loads in the browser.
async function Loaded({ params }: { params: Promise<{ ruleKey: string }> }) {
  const { ruleKey } = await params
  return <CanaryView ruleKey={ruleKey} />
}

export default function CanaryPage({ params }: { params: Promise<{ ruleKey: string }> }) {
  return (
    <main className="wrap">
      <Suspense
        fallback={
          <section className="box" aria-label="Loading canary">
            <div className="label" role="status">
              Loading canary...
            </div>
          </section>
        }
      >
        <Loaded params={params} />
      </Suspense>
    </main>
  )
}
