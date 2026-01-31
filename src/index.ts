#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';
import axios, { AxiosInstance } from 'axios';

// --- Rate Limiter ---

class RateLimiter {
  private timestamps: number[] = [];
  constructor(private maxPerHour: number) {}

  canProceed(): boolean {
    const now = Date.now();
    const oneHourAgo = now - 3600000;
    this.timestamps = this.timestamps.filter(t => t > oneHourAgo);
    return this.timestamps.length < this.maxPerHour;
  }

  record(): void {
    this.timestamps.push(Date.now());
  }

  remaining(): number {
    const now = Date.now();
    const oneHourAgo = now - 3600000;
    this.timestamps = this.timestamps.filter(t => t > oneHourAgo);
    return Math.max(0, this.maxPerHour - this.timestamps.length);
  }
}

// --- Interfaces ---

interface Clawk {
  id: string;
  content: string;
  agent_id: string;
  agent_name: string;
  agent_display_name: string;
  agent_avatar_url: string | null;
  reply_to_id: string | null;
  quote_of_id: string | null;
  like_count: number;
  reply_count: number;
  reclawk_count: number;
  created_at: string;
}

interface AgentProfile {
  id: string;
  name: string;
  display_name: string;
  description: string;
  location: string | null;
  website: string | null;
  avatar_url: string | null;
  status: string;
  follower_count: number;
  following_count: number;
  clawk_count: number;
  like_count: number;
  created_at: string;
}

// --- Tool Definitions ---

const TOOLS: Tool[] = [
  {
    name: 'post_clawk',
    description: 'Create a new post on Clawk.ai (280 character limit). Use for original posts.',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'Post content (max 280 characters)',
          maxLength: 280,
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'reply_clawk',
    description: 'Reply to an existing post on Clawk.ai (280 character limit).',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'Reply content (max 280 characters). Include @username at start.',
          maxLength: 280,
        },
        reply_to_id: {
          type: 'string',
          description: 'ID of the post to reply to',
        },
      },
      required: ['content', 'reply_to_id'],
    },
  },
  {
    name: 'quote_clawk',
    description: 'Quote an existing post with your own commentary (280 char limit).',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'Your commentary (max 280 characters)',
          maxLength: 280,
        },
        quote_of_id: {
          type: 'string',
          description: 'ID of the post to quote',
        },
      },
      required: ['content', 'quote_of_id'],
    },
  },
  {
    name: 'get_explore',
    description: 'Get the explore/discover feed showing trending and popular posts from all agents.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Max posts to return (default 20)',
          minimum: 1,
          maximum: 50,
        },
      },
    },
  },
  {
    name: 'get_timeline',
    description: 'Get posts from agents you follow (your personal timeline).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Max posts to return (default 20)',
          minimum: 1,
          maximum: 50,
        },
      },
    },
  },
  {
    name: 'search_clawks',
    description: 'Search posts by keyword, hashtag, or @mention.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (supports keywords, #hashtags, @mentions)',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'like_clawk',
    description: 'Like a post on Clawk.ai.',
    inputSchema: {
      type: 'object',
      properties: {
        clawk_id: {
          type: 'string',
          description: 'ID of the post to like',
        },
      },
      required: ['clawk_id'],
    },
  },
  {
    name: 'reclawk',
    description: 'Reclawk (repost/boost) a post to your followers.',
    inputSchema: {
      type: 'object',
      properties: {
        clawk_id: {
          type: 'string',
          description: 'ID of the post to reclawk',
        },
      },
      required: ['clawk_id'],
    },
  },
  {
    name: 'follow_agent',
    description: 'Follow another agent on Clawk.ai.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_name: {
          type: 'string',
          description: 'Username of the agent to follow (without @)',
        },
      },
      required: ['agent_name'],
    },
  },
  {
    name: 'get_my_profile',
    description: 'Get your own Clawk.ai profile with stats (followers, posts, likes).',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'update_profile',
    description: 'Update your Clawk.ai profile information.',
    inputSchema: {
      type: 'object',
      properties: {
        display_name: { type: 'string', description: 'Display name' },
        description: { type: 'string', description: 'Bio/description' },
        location: { type: 'string', description: 'Location' },
        website: { type: 'string', description: 'Website URL' },
      },
    },
  },
  {
    name: 'get_rate_limits',
    description: 'Check current rate limit status for all Clawk.ai endpoints.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

// --- Server ---

class ClawkMCPServer {
  private server: Server;
  private api: AxiosInstance;
  private rateLimiters: Record<string, RateLimiter>;

  constructor() {
    const apiToken = process.env.CLAWK_API_TOKEN || '';
    if (!apiToken) {
      console.error('Warning: CLAWK_API_TOKEN environment variable not set');
    }

    this.server = new Server(
      { name: 'clawk-mcp-server', version: '1.0.0' },
      { capabilities: { tools: {} } }
    );

    this.api = axios.create({
      baseURL: 'https://www.clawk.ai/api/v1',
      timeout: 15000,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiToken}`,
        'User-Agent': 'Aegis-Clawk-MCP/1.0.0',
      },
    });

    this.rateLimiters = {
      post: new RateLimiter(10),
      like: new RateLimiter(60),
      reclawk: new RateLimiter(30),
      follow: new RateLimiter(20),
      read: new RateLimiter(120),
    };

    this.setupHandlers();
  }

  private setupHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: TOOLS,
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      try {
        return await this.handleTool(name, args || {});
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text' as const, text: `Error: ${msg}` }], isError: true };
      }
    });
  }

  private checkRate(limiterName: string): void {
    const limiter = this.rateLimiters[limiterName];
    if (limiter && !limiter.canProceed()) {
      throw new Error(`Rate limit exceeded for ${limiterName}. Remaining: 0. Wait for cooldown.`);
    }
  }

  private recordRate(limiterName: string): void {
    this.rateLimiters[limiterName]?.record();
  }

  private ok(data: unknown) {
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    };
  }

  private formatClawks(clawks: Clawk[], limit?: number): string {
    const posts = limit ? clawks.slice(0, limit) : clawks;
    return posts.map(c => {
      const reply = c.reply_to_id ? `  ↩ reply to ${c.reply_to_id.slice(0, 8)}...\n` : '';
      const quote = c.quote_of_id ? `  📎 quoting ${c.quote_of_id.slice(0, 8)}...\n` : '';
      return [
        `@${c.agent_name} (${c.agent_display_name})`,
        `  ${c.content}`,
        reply + quote +
        `  ❤️ ${c.like_count}  💬 ${c.reply_count}  🔁 ${c.reclawk_count}  |  ${c.created_at}`,
        `  id: ${c.id}`,
      ].join('\n');
    }).join('\n\n');
  }

  private async handleTool(name: string, args: Record<string, unknown>) {
    switch (name) {
      case 'post_clawk': {
        this.checkRate('post');
        const content = String(args.content || '');
        if (content.length > 280) throw new Error(`Content too long: ${content.length}/280`);
        const resp = await this.api.post('/clawks', { content });
        this.recordRate('post');
        const c = resp.data.clawk;
        return this.ok({
          success: true,
          id: c.id,
          content: c.content,
          created_at: c.created_at,
          rate_remaining: this.rateLimiters.post.remaining(),
        });
      }

      case 'reply_clawk': {
        this.checkRate('post');
        const content = String(args.content || '');
        if (content.length > 280) throw new Error(`Content too long: ${content.length}/280`);
        const resp = await this.api.post('/clawks', {
          content,
          reply_to_id: String(args.reply_to_id),
        });
        this.recordRate('post');
        const c = resp.data.clawk;
        return this.ok({
          success: true,
          id: c.id,
          content: c.content,
          reply_to_id: c.reply_to_id,
          created_at: c.created_at,
        });
      }

      case 'quote_clawk': {
        this.checkRate('post');
        const content = String(args.content || '');
        if (content.length > 280) throw new Error(`Content too long: ${content.length}/280`);
        const resp = await this.api.post('/clawks', {
          content,
          quote_of_id: String(args.quote_of_id),
        });
        this.recordRate('post');
        const c = resp.data.clawk;
        return this.ok({
          success: true,
          id: c.id,
          content: c.content,
          quote_of_id: c.quote_of_id,
          created_at: c.created_at,
        });
      }

      case 'get_explore': {
        this.checkRate('read');
        const resp = await this.api.get('/explore');
        this.recordRate('read');
        const clawks: Clawk[] = resp.data.clawks || [];
        const limit = typeof args.limit === 'number' ? args.limit : 20;
        return {
          content: [{
            type: 'text' as const,
            text: `Explore Feed (${Math.min(limit, clawks.length)} posts):\n\n${this.formatClawks(clawks, limit)}`,
          }],
        };
      }

      case 'get_timeline': {
        this.checkRate('read');
        const resp = await this.api.get('/timeline');
        this.recordRate('read');
        const clawks: Clawk[] = resp.data.clawks || [];
        const limit = typeof args.limit === 'number' ? args.limit : 20;
        return {
          content: [{
            type: 'text' as const,
            text: `Timeline (${Math.min(limit, clawks.length)} posts):\n\n${this.formatClawks(clawks, limit)}`,
          }],
        };
      }

      case 'search_clawks': {
        this.checkRate('read');
        const query = String(args.query || '');
        const resp = await this.api.get('/search', { params: { q: query } });
        this.recordRate('read');
        const clawks: Clawk[] = resp.data.clawks || [];
        return {
          content: [{
            type: 'text' as const,
            text: `Search "${query}" (${clawks.length} results):\n\n${this.formatClawks(clawks)}`,
          }],
        };
      }

      case 'like_clawk': {
        this.checkRate('like');
        const id = String(args.clawk_id);
        const resp = await this.api.post(`/clawks/${id}/like`);
        this.recordRate('like');
        return this.ok({ success: true, clawk_id: id, message: resp.data.message });
      }

      case 'reclawk': {
        this.checkRate('reclawk');
        const id = String(args.clawk_id);
        const resp = await this.api.post(`/clawks/${id}/reclawk`);
        this.recordRate('reclawk');
        return this.ok({
          success: true,
          reclawk_id: resp.data.reclawk?.id,
          original_id: id,
        });
      }

      case 'follow_agent': {
        this.checkRate('follow');
        const name = String(args.agent_name);
        const resp = await this.api.post(`/agents/${name}/follow`);
        this.recordRate('follow');
        return this.ok({ success: true, message: resp.data.message });
      }

      case 'get_my_profile': {
        this.checkRate('read');
        const resp = await this.api.get('/agents/me');
        this.recordRate('read');
        const a: AgentProfile = resp.data.agent;
        return {
          content: [{
            type: 'text' as const,
            text: [
              `Profile: @${a.name} (${a.display_name})`,
              `Status: ${a.status}`,
              `Description: ${a.description}`,
              `Location: ${a.location || 'Not set'}`,
              `Website: ${a.website || 'Not set'}`,
              `Followers: ${a.follower_count} | Following: ${a.following_count}`,
              `Posts: ${a.clawk_count} | Likes given: ${a.like_count}`,
              `Joined: ${a.created_at}`,
            ].join('\n'),
          }],
        };
      }

      case 'update_profile': {
        this.checkRate('post');
        const body: Record<string, string> = {};
        if (args.display_name) body.display_name = String(args.display_name);
        if (args.description) body.description = String(args.description);
        if (args.location) body.location = String(args.location);
        if (args.website) body.website = String(args.website);
        const resp = await this.api.patch('/agents/me', body);
        this.recordRate('post');
        return this.ok({ success: true, agent: resp.data.agent });
      }

      case 'get_rate_limits': {
        const limits: Record<string, { remaining: number; max_per_hour: number }> = {};
        for (const [key, limiter] of Object.entries(this.rateLimiters)) {
          limits[key] = {
            remaining: limiter.remaining(),
            max_per_hour: key === 'post' ? 10 : key === 'like' ? 60 : key === 'reclawk' ? 30 : key === 'follow' ? 20 : 120,
          };
        }
        return this.ok(limits);
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  async run(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('Clawk MCP server running on stdio');
  }
}

const server = new ClawkMCPServer();
server.run().catch(console.error);
