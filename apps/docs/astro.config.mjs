// @ts-check
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import rehypeBaseLinks from "./plugins/rehype-base-links.mjs";

// Deployed to GitHub Pages at https://mokalabs.dev. The Docs workflow passes the real
// address (DOCS_SITE / DOCS_BASE), e.g. https://mokahq.github.io and "/mokalabs" without the domain.
const site = process.env.DOCS_SITE ?? "https://mokalabs.dev";
const base = process.env.DOCS_BASE ?? "/";

export default defineConfig({
  site,
  base,
  markdown: { rehypePlugins: [[rehypeBaseLinks, { base }]] },
  integrations: [
    starlight({
      title: "Moka",
      description: "Any LLM. Any MCP server. Any skill. One command.",
      logo: { src: "./src/assets/logo.svg", replacesTitle: false },
      favicon: "/favicon.svg",
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/mokahq/mokalabs" },
        { icon: "seti:npm", label: "npm", href: "https://www.npmjs.com/package/@mokalabs/sandbox" },
      ],
      editLink: { baseUrl: "https://github.com/mokahq/mokalabs/edit/main/apps/docs/" },
      lastUpdated: true,
      customCss: ["./src/styles/theme.css"],
      head: [
        { tag: "meta", attrs: { property: "og:image", content: new URL(`${base.replace(/\/$/, "")}/og.png`, site).href } },
        // What the site is, for search engines and the URL-category databases corporate web filters use.
        { tag: "meta", attrs: { name: "keywords", content: "MCP, Model Context Protocol, LLM, AI agents, developer tools, MCP inspector, tool testing, open source" } },
        { tag: "meta", attrs: { name: "author", content: "Moka Labs" } },
        { tag: "meta", attrs: { name: "category", content: "Technology / Software development" } },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
        {
          tag: "script",
          attrs: { type: "application/ld+json" },
          content: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "SoftwareApplication",
            name: "Moka",
            description: "Open-source developer tool to test, inspect and debug MCP servers and LLM agents locally.",
            applicationCategory: "DeveloperApplication",
            operatingSystem: "macOS, Linux, Windows",
            license: "https://opensource.org/licenses/MIT",
            offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
            url: site,
            sameAs: ["https://github.com/mokahq/mokalabs", "https://www.npmjs.com/package/@mokalabs/sandbox"],
          }),
        },
      ],
      sidebar: [
        {
          label: "Start here",
          items: [
            { label: "Introduction", slug: "introduction" },
            { label: "Quickstart", slug: "quickstart" },
            { label: "Installation", slug: "installation" },
            { label: "Tutorial: your first demo", slug: "tutorial" },
          ],
        },
        {
          label: "Guides",
          items: [
            { label: "Models & providers", slug: "guides/models" },
            { label: "Agents (LangGraph, CrewAI, Hermes)", slug: "guides/agents", badge: { text: "New", variant: "tip" } },
            { label: "Traces (OpenTelemetry)", slug: "guides/traces", badge: { text: "New", variant: "tip" } },
            { label: "Chat, files & replay", slug: "guides/chat", badge: { text: "New", variant: "tip" } },
            { label: "Web search", slug: "guides/web-search", badge: { text: "New", variant: "tip" } },
            { label: "Speech to text", slug: "guides/speech-to-text", badge: { text: "New", variant: "tip" } },
            { label: "MCP servers", slug: "guides/mcp-servers" },
            { label: "Sign-in, elicitation & sampling", slug: "guides/mcp-auth-elicitation" },
            { label: "MCP 2026-07-28", slug: "guides/mcp-2026", badge: { text: "New", variant: "tip" } },
            { label: "Skills", slug: "guides/skills" },
            { label: "Workspaces & demos", slug: "guides/workspaces" },
            { label: "Inspector", slug: "guides/inspector" },
            { label: "Proxy for your AI editor", slug: "guides/proxy", badge: { text: "New", variant: "tip" } },
            { label: "Tool & agent tests", slug: "guides/tests" },
            { label: "Improve tool wording", slug: "guides/improve" },
            { label: "Record, replay & faults", slug: "guides/record-replay" },
            { label: "Time-travel", slug: "guides/time-travel", badge: { text: "New", variant: "tip" } },
            { label: "Breakpoints", slug: "guides/breakpoints", badge: { text: "New", variant: "tip" } },
            { label: "Server Studio", slug: "guides/studio", badge: { text: "New", variant: "tip" } },
            { label: "Security check", slug: "guides/security", badge: { text: "New", variant: "tip" } },
            { label: "Compare models", slug: "guides/compare" },
            { label: "Tool runner", slug: "guides/tool-runner" },
            { label: "Tool approvals", slug: "guides/approvals" },
            { label: "Export to code", slug: "guides/export" },
          ],
        },
        {
          label: "Generative UI",
          badge: { text: "New", variant: "tip" },
          items: [
            { label: "Overview", slug: "generative-ui/overview" },
            { label: "MCP Apps", slug: "generative-ui/mcp-apps" },
            { label: "Build an MCP App", slug: "generative-ui/build-an-mcp-app" },
            { label: "A2UI", slug: "generative-ui/a2ui" },
            { label: "A2UI component catalog", slug: "generative-ui/a2ui-components" },
            { label: "Customize the render tool", slug: "generative-ui/customize" },
            { label: "Custom catalogs", slug: "generative-ui/catalogs" },
          ],
        },
        {
          label: "Deploy & share",
          items: [
            { label: "Docker", slug: "deploy/docker" },
            { label: "Sharing demos", slug: "deploy/sharing" },
            { label: "Security", slug: "deploy/security" },
            { label: "Corporate networks", slug: "deploy/corporate-networks" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "CLI", slug: "reference/cli" },
            { label: "moka.json", slug: "reference/config" },
            { label: "Environment variables", slug: "reference/environment" },
            { label: "Inspector events", slug: "reference/events" },
            { label: "HTTP API", slug: "reference/http-api" },
            { label: "@mokalabs/core", slug: "reference/core" },
          ],
        },
        {
          label: "Help",
          items: [
            { label: "Troubleshooting", slug: "help/troubleshooting" },
            { label: "FAQ", slug: "help/faq" },
            { label: "Contributing", slug: "help/contributing" },
          ],
        },
      ],
    }),
  ],
});
