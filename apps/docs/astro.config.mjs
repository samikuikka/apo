// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import astroMermaid from 'astro-mermaid';
import react from '@astrojs/react';

// apo docs — Astro Starlight, themed to the apo dark/monochrome identity
// (see src/styles/custom.css and docs/design.md). https://starlight.astro.build/
export default defineConfig({
	site: 'https://docs.test-apo.online',
	integrations: [
		starlight({
			title: 'apo',
			logo: { src: './src/assets/signal-sphere-small.svg', alt: 'apo' },
			favicon: '/brand/signal-sphere-favicon-32.png',
			social: [
				{ icon: 'github', label: 'GitHub', href: 'https://github.com/samikuikka/apo' },
			],
			sidebar: [
				{
					label: 'Getting Started',
					items: [
						{ label: 'Overview', slug: 'overview' },
						{ label: 'Why apo', slug: 'why-apo' },
						{ label: 'Quickstart', slug: 'quickstart' },
						{ label: 'Hosted Alpha', slug: 'hosted-alpha' },
					{ label: 'Alpha Policy', slug: 'alpha-policy' },
					],
				},
				{
					label: 'Concepts',
					items: [
						{ label: 'Mental model', slug: 'concepts/mental-model' },
						{ label: 'Tasks', slug: 'concepts/tasks' },
						{ label: 'Adapters', slug: 'concepts/adapters' },
						{ label: 'Tests', slug: 'concepts/tests' },
						{ label: 'Judging', slug: 'concepts/judging' },
						{ label: 'Traces', slug: 'concepts/traces' },
						{ label: 'Schedules', slug: 'concepts/schedules' },
						{ label: 'Automations', slug: 'concepts/automations' },
						{ label: 'Failure Groups', slug: 'concepts/failure-groups' },
					],
				},
				{
					label: 'Guides',
					items: [
						{ label: 'Define a Task', slug: 'guides/define-a-task' },
						{ label: 'Test a RAG Agent', slug: 'guides/testing-rag' },
						{ label: 'Steer a running agent', slug: 'guides/steer-a-running-agent' },
						{ label: 'Run and debug', slug: 'guides/run-and-debug' },
						{ label: 'Send service traces', slug: 'guides/send-service-traces' },
					{ label: 'Import transcripts', slug: 'guides/import-transcripts' },
						{ label: 'Close the loop', slug: 'guides/loop-engineering' },
					],
				},
					{
						label: 'Self-Hosting',
						items: [
							{ label: 'Alpha Topology', slug: 'self-hosting/topology' },
							{ label: 'Publish on a Domain', slug: 'self-hosting/public-server' },
							{ label: 'Configuration', slug: 'self-hosting/configuration' },
							{ label: 'Data Growth and Retention', slug: 'self-hosting/data-growth' },
						],
					},
				{
					label: 'Reference',
					items: [
						{ label: 'Overview', slug: 'reference/overview' },
						{
							label: '@apo-ai/sdk/agent-task',
							collapsed: false,
							items: [
								{ label: 'Task API', slug: 'reference/task' },
								{ label: 'Adapter API', slug: 'reference/adapter' },
								{ label: 'Assertions API', slug: 'reference/assertions' },
								{ label: 'Tracing integrations', slug: 'reference/tracing-integrations' },
								{ label: 'Running tasks', slug: 'reference/running' },
								{ label: 'Flow normalizers', slug: 'reference/flow-normalizers' },
							],
						},
						{
							label: '@apo-ai/sdk',
							collapsed: false,
							items: [
								{ label: 'Tracing', slug: 'reference/tracing' },
							],
						},
						{
							label: 'HTTP & operator',
							collapsed: false,
							items: [
								{ label: 'Schedule API', slug: 'reference/schedule-schema' },
								{ label: 'Configuration', slug: 'reference/configuration' },
							],
						},
					],
				},
			{
				label: 'CLI',
				items: [
					{ label: 'Overview', slug: 'cli' },
					{ label: 'login / logout', slug: 'cli/auth' },
					{ label: 'init', slug: 'cli/init' },
					{ label: 'status', slug: 'cli/status' },
					{ label: 'run', slug: 'cli/run' },
					{ label: 'project', slug: 'cli/project' },
					{
						label: 'task',
						collapsed: false,
						items: [
							{ label: 'task publish', slug: 'cli/task-publish' },
							{ label: 'task run', slug: 'cli/task-run' },
							{ label: 'task list', slug: 'cli/task-list' },
							{ label: 'task show', slug: 'cli/task-show' },
						],
					},
					{ label: 'connect', slug: 'cli/connect' },
					{
						label: 'runs',
						collapsed: false,
						items: [
							{ label: 'runs list', slug: 'cli/runs-list' },
							{ label: 'runs show', slug: 'cli/runs-show' },
							{ label: 'runs deliverable', slug: 'cli/runs-deliverable' },
							{ label: 'runs rejudge', slug: 'cli/runs-rejudge' },
							{ label: 'runs correct', slug: 'cli/runs-correct' },
							{ label: 'notes', slug: 'cli/notes' },
							{ label: 'runs judgments', slug: 'cli/runs-judgments' },
							{ label: 'runs delete', slug: 'cli/runs-delete' },
							{ label: 'runs export', slug: 'cli/runs-export' },
						],
					},
				{
					label: 'automations',
					collapsed: false,
					items: [
						{ label: 'automations list', slug: 'cli/automations-list' },
						{ label: 'automations create', slug: 'cli/automations-create' },
					],
				},
				{
					label: 'traces',
					collapsed: false,
					items: [
						{ label: 'traces import', slug: 'cli/traces-import' },
					{ label: 'traces list', slug: 'cli/traces-list' },
						{ label: 'traces show', slug: 'cli/traces-show' },
					],
				},
					{
						label: 'batch',
						collapsed: false,
						items: [
							{ label: 'batch show / list / delete', slug: 'cli/batch' },
						],
					},
					{
						label: 'failure-groups',
						collapsed: false,
						items: [
							{ label: 'config / refresh / show', slug: 'cli/failure-groups' },
						],
					},
				],
			},
			{
				label: 'Ecosystem',
				items: [
					{ label: 'Overview', slug: 'ecosystem' },
					{ label: 'OTLP framework setup', slug: 'ecosystem/otel-framework-setup' },
				],
			},
			],
			customCss: ['./src/styles/custom.css'],
			components: {
				// Hide the right-side TOC below 1536px (Flue's 2xl breakpoint) so the
				// content column gets the full main width and centers further right.
				// See src/components/TwoColumnContent.astro for the override.
				TwoColumnContent: './src/components/TwoColumnContent.astro',
				// Load Inter + JetBrains Mono from Google Fonts, matching Flue's docs.
				// Font-family is wired up in src/styles/custom.css via --sl-font.
				Head: './src/components/Head.astro',
				// Adds a centered signal-sphere cover above the H1 on selected pages
				// (e.g. Why apo), matching flue's DocsCover-above-the-title placement.
				// See src/components/PageTitle.astro for the page gating.
				PageTitle: './src/components/PageTitle.astro',
				// Splash hero: renders the animated signal sphere above the title.
				// See src/components/Hero.astro.
				Hero: './src/components/Hero.astro',
				// Section tabs (Guide / Reference / CLI / Ecosystem) in the
				// header. See src/lib/docs-navigation.ts for the section model.
				Header: './src/components/Header.astro',
				// Logo node is persisted across navigations so the SVG doesn't
				// re-decode/flash on each view transition. See SiteTitle.astro.
				SiteTitle: './src/components/SiteTitle.astro',
				// Filters the sidebar to only the active section's groups.
				// See src/lib/docs-navigation.ts.
				Sidebar: './src/components/Sidebar.astro',
				// Renders sidebar groups as always-visible nested lists with no
				// collapse toggle — parent labels are plain headings, children
				// always show. Matches flue's sidebar. See SidebarSublist.astro.
				SidebarSublist: './src/components/SidebarSublist.astro',
				// Drops the light/dark ThemeSelect from the mobile menu footer —
				// docs are dark-only (design.md). See MobileMenuFooter.astro.
				MobileMenuFooter: './src/components/MobileMenuFooter.astro',
			},
		}),
		astroMermaid(),
		react(),
	],
});
