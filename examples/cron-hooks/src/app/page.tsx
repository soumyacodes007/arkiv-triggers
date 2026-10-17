import { CronHooks } from "@/components/cron-hooks"
import { WalletProvider } from "@/components/wallet-provider"

// The page is a server component. Everything that touches the chain or a wallet is a client component
// underneath, so no bigint, key or wallet object ever crosses the server boundary.
export default function Home() {
  return (
    <WalletProvider>
      <CronHooks />
    </WalletProvider>
  )
}
