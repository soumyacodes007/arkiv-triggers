import Canary from '@/components/Canary'
import { PublicCheck } from '@/components/PublicCheck'

export default function Home() {
  return (
    <main className="wrap">
      <header>
        <div className="label">Censorship-resistant · open source · on Arkiv</div>
        <h1>CANARY</h1>
        <p className="mute">
          A warrant canary. Check in to keep it alive. If you stop, the rule on Arkiv fires publicly, and no server can
          be switched off to stop it.
        </p>
      </header>
      <Canary />
      <PublicCheck />
      <footer className="mute small top-gap">
        Arkiv Tiramisu testnet · rules and receipts are public · any worker in the open network can fire a rule
      </footer>
    </main>
  )
}
