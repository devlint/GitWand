---
layout: page
title: GitWand — the Git client for several agents on one repository
description: GitWand is a free, open-source, native Git client. Each task gets its own folder and branch, coding agents work side by side, conflicts are announced before the merge, and the ones that were never decisions settle by rules. macOS, Linux, Windows.
head:
  - - meta
    - property: og:title
      content: GitWand — the Git client for several agents on one repository
  - - meta
    - property: og:description
      content: One repository, several agents, a branch each. A free, native Git client that announces conflicts before the merge and settles by rules the ones that were never decisions.
  - - script
    - type: application/ld+json
    - |
      {
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        "name": "GitWand",
        "applicationCategory": "DeveloperApplication",
        "operatingSystem": "macOS, Linux, Windows",
        "description": "A free, open-source, native Git client where each task has its own folder and branch, so several coding agents can work on one repository. It announces conflicts before the merge and auto-resolves deterministically the merge conflicts that carry no decision, with a per-hunk confidence score and full decision trace. Includes a CLI, a VS Code extension and an MCP server for AI agents.",
        "url": "https://gitwand.app",
        "downloadUrl": "https://github.com/devlint/GitWand/releases",
        "license": "https://opensource.org/licenses/MIT",
        "softwareVersion": "4.0.0",
        "offers": { "@type": "Offer", "price": "0", "priceCurrency": "USD" },
        "author": { "@type": "Organization", "name": "Devlint", "url": "https://github.com/devlint" }
      }
  - - script
    - type: application/ld+json
    - |
      {
        "@context": "https://schema.org",
        "@type": "FAQPage",
        "mainEntity": [
          { "@type": "Question", "name": "Is GitWand really free?", "acceptedAnswer": { "@type": "Answer", "text": "Yes. It is open source under the MIT license: you can use it, change it and share it. There is no account, and no paid version." } },
          { "@type": "Question", "name": "Do I need AI agents to use it?", "acceptedAnswer": { "@type": "Answer", "text": "No. A task is a folder and a branch, and you can be the one working in it. The classic interface is there too, and every AI feature is off until you set it up." } },
          { "@type": "Question", "name": "I come from GitWand 3. What changes?", "acceptedAnswer": { "@type": "Answer", "text": "The first start of version 4 shows both interfaces and asks which one should open. The classic one is the interface you know. It also asks once which of your repositories to keep." } },
          { "@type": "Question", "name": "Does my code leave my machine?", "acceptedAnswer": { "@type": "Answer", "text": "Not by itself. GitWand works locally, and the engine uses no model. If you connect an AI provider or an agent, that one receives what you send it. GitWand also sends anonymous launch statistics (version, system, language, interface), with no repository data, and one switch in Settings turns them off." } },
          { "@type": "Question", "name": "Does it work with my Git host?", "acceptedAnswer": { "@type": "Answer", "text": "It works with any Git repository. Pull requests are supported on GitHub, GitLab, Bitbucket, Azure DevOps, Gitea and Forgejo." } },
          { "@type": "Question", "name": "How do I install the MCP server?", "acceptedAnswer": { "@type": "Answer", "text": "With Claude Code: claude mcp add gitwand -- npx -y @gitwand/mcp. The guide covers Claude Desktop, Cursor, Windsurf and the others." } }
        ]
      }
---

<HomeLanding />
