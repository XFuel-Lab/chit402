import { Routes, Route } from 'react-router-dom';
import Layout from './components/Layout';
import Home from './pages/Home';
import ChitHome from './pages/ChitHome';
import ChitIn15Lines from './pages/ChitIn15Lines';
import OneF916Link from './pages/OneF916Link';
import Docs from './pages/Docs';
import DocsDoors from './pages/DocsDoors';
import Doors from './pages/Doors';
import ElizaPlugin from './pages/ElizaPlugin';
import FrameworkAdapters from './pages/FrameworkAdapters';
import CloudflareDocs from './pages/CloudflareDocs';
import CloudflareX402Docs from './pages/CloudflareX402Docs';
import OpenClawDocs from './pages/OpenClawDocs';
import AcpDocs from './pages/AcpDocs';
import SwarmPlatforms from './pages/SwarmPlatforms';
import Pricing from './pages/Pricing';
import Products from './pages/Products';
import GatewayV1 from './pages/GatewayV1';
import NotFound from './pages/NotFound';
import Security from './pages/Security';
import IssuerTrust from './pages/IssuerTrust';
import AgentShop from './pages/AgentShop';
import Book from './pages/Book';
import BookBot from './pages/BookBot';
import Register from './pages/Register';
import PrivateSpendDocs from './pages/PrivateSpendDocs';
import ReceiptCheckDocs from './pages/ReceiptCheckDocs';
import ReceiptCheck from './pages/ReceiptCheck';
import ReceiptShareRedirect from './pages/ReceiptShareRedirect';
import VerifyDocs from './pages/VerifyDocs';
import Activity from './pages/Activity';
import Audit from './pages/Audit';
import Board from './pages/Board';
import { isChitHost } from './hostConfig';

function HomePage() {
  return isChitHost() ? <ChitHome /> : <Home />;
}

export default function App() {
  return (
    <Routes>
      {/* Layout wrapper (no path) ensures all routes render within the shell. */}
      <Route element={<Layout />}>
        <Route path="/" element={<HomePage />} />
        <Route path="/doors" element={<Doors />} />
        <Route path="/docs" element={<Docs />} />
        <Route path="/docs/doors" element={<DocsDoors />} />
        <Route path="/docs/chit-in-15-lines" element={<ChitIn15Lines />} />
        <Route path="/docs/1f916-link" element={<OneF916Link />} />
        <Route path="/docs/eliza" element={<ElizaPlugin />} />
        <Route path="/docs/framework-adapters" element={<FrameworkAdapters />} />
        <Route path="/docs/langchain" element={<FrameworkAdapters />} />
        <Route path="/docs/ai-sdk" element={<FrameworkAdapters />} />
        <Route path="/docs/cloudflare" element={<CloudflareDocs />} />
        <Route path="/docs/cloudflare-x402" element={<CloudflareX402Docs />} />
        <Route path="/docs/openclaw" element={<OpenClawDocs />} />
        <Route path="/docs/acp" element={<AcpDocs />} />
        <Route path="/docs/private-spend" element={<PrivateSpendDocs />} />
        <Route path="/docs/receipt-check" element={<ReceiptCheckDocs />} />
        <Route path="/check" element={<ReceiptCheck />} />
        <Route path="/r/:id" element={<ReceiptShareRedirect />} />
        <Route path="/r/:id/" element={<ReceiptShareRedirect />} />
        <Route path="/receipt/:id" element={<ReceiptShareRedirect />} />
        <Route path="/receipt/:id/" element={<ReceiptShareRedirect />} />
        <Route path="/docs/verify" element={<VerifyDocs />} />
        <Route path="/docs/swarm-platforms" element={<SwarmPlatforms />} />
        <Route path="/docs/olas" element={<SwarmPlatforms />} />
        <Route path="/docs/theoriq" element={<SwarmPlatforms />} />
        <Route path="/products" element={<Products />} />
        <Route path="/pricing" element={<Pricing />} />
        <Route path="/security" element={<Security />} />
        <Route path="/trust" element={<IssuerTrust />} />
        <Route path="/v1" element={<GatewayV1 />} />
        <Route path="/v1/*" element={<GatewayV1 />} />
        <Route path="/agent-shop" element={<AgentShop />} />
        <Route path="/book" element={<Book />} />
        <Route path="/register" element={<Register />} />
        <Route path="/book-bot" element={<BookBot />} />
        <Route path="/activity" element={<Activity />} />
        <Route path="/audit" element={<Audit />} />
        <Route path="/board" element={<Board />} />
        <Route path="/board/:id" element={<Board />} />
        {/* Catch-all: branded 404 for ALL unknown paths including gated legacy pages. */}
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}
