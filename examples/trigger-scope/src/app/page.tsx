import WorkersPanel from "@/components/WorkersPanel";
import LiveFeed from "@/components/LiveFeed";
import AuditPanel from "@/components/AuditPanel";
import RunWorkerPanel from "@/components/RunWorkerPanel";

export default function Home() {
  return (
    <main className="shell">
      <header>
        <h1 className="title">
          TRIGGER SCOPE<span className="cursor">_</span>
        </h1>
        <p className="dim">
          read-only explorer · Arkiv Tiramisu testnet · no wallet · no backend · open source
        </p>
        <p className="muted-small">
          Censorship resistant, open source, private, secure. Everything here is read from Arkiv by this page in
          your browser.
        </p>
      </header>
      <WorkersPanel />
      <LiveFeed />
      <AuditPanel />
      <RunWorkerPanel />
      <footer className="muted-small" style={{ marginTop: 28 }}>
        arkiv-triggers SDK, MIT · Arkiv Tiramisu testnet (chain 7738577)
      </footer>
    </main>
  );
}
