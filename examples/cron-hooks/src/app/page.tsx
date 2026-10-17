import { CronHooks } from "@/components/cron-hooks"

// The page itself is a server component; everything that touches the chain or the wallet is a client
// component underneath it, so no bigint or wallet object ever crosses the server boundary.
export default function Home() {
  return <CronHooks />
}
