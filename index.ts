/**
 * claw-search - Self-hosted private web search for OpenClaw
 * Using SearXNG for privacy-focused search results
 * 
 * @version 1.3.0
 * @license MIT
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

interface PluginConfig {
  baseUrl?: string;
  maxResults?: number;
  language?: string;
  safesearch?: number;
  timeout?: number;
  retries?: number;
  cacheTtl?: number;
}

interface SearchToolConfig {
  name: string;
  description: string;
  category: string;
  formatResult: (result: any, idx: number) => string;
  additionalParams?: Record<string, any>;
}

interface SearchParams {
  query: string;
  count?: number;
  category: string;
  formatResult: (result: any, idx: number) => string;
}

interface CacheEntry {
  data: any;
  timestamp: number;
}

// Simple in-memory cache
const searchCache = new Map<string, CacheEntry>();

// Health status tracker
let healthStatus = {
  lastCheck: 0,
  isHealthy: true,
  lastError: ''
};

export default function (api: OpenClawPluginApi) {
  const pluginConfig: PluginConfig = api.config.plugins?.entries?.['claw-search']?.config || {};

  /**
   * Sleep utility for retry delays
   */
  function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Log helper with consistent format
   */
  function log(level: 'info' | 'warn' | 'error', message: string, data?: any) {
    const timestamp = new Date().toISOString();
    const prefix = `[claw-search ${timestamp}]`;
    const logMsg = data ? `${prefix} ${message}` : `${prefix} ${message}`;
    
    if (level === 'error') {
      console.error(logMsg, data || '');
    } else if (level === 'warn') {
      console.warn(logMsg, data || '');
    } else {
      console.log(logMsg, data || '');
    }
  }

  /**
   * Validate and sanitize search query
   */
  function validateQuery(query: string): string {
    if (!query || typeof query !== 'string') {
      throw new Error('Search query must be a non-empty string');
    }
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      throw new Error('Search query cannot be empty');
    }
    if (trimmed.length > 500) {
      throw new Error('Search query too long (max 500 characters)');
    }
    return trimmed;
  }

  /**
   * Get cached result if valid
   */
  function getCached(key: string): any | null {
    const cacheTtl = (pluginConfig.cacheTtl || 300) * 1000; // Default 5 minutes
    const entry = searchCache.get(key);
    
    if (entry && (Date.now() - entry.timestamp) < cacheTtl) {
      log('info', `Cache hit for query`);
      return entry.data;
    }
    
    return null;
  }

  /**
   * Store result in cache
   */
  function setCache(key: string, data: any): void {
    // Limit cache size to prevent memory issues
    if (searchCache.size > 100) {
      // Remove oldest entries
      const keys = Array.from(searchCache.keys()).slice(0, 20);
      keys.forEach(k => searchCache.delete(k));
    }
    
    searchCache.set(key, {
      data,
      timestamp: Date.now()
    });
  }

  /**
   * Generate cache key
   */
  function getCacheKey(query: string, category: string, maxResults: number): string {
    return `${category}:${query}:${maxResults}`;
  }

  /**
   * Check SearXNG health status
   */
  async function checkHealth(): Promise<boolean> {
    const now = Date.now();
    
    // Only check every 30 seconds
    if (now - healthStatus.lastCheck < 30000) {
      return healthStatus.isHealthy;
    }
    
    const baseUrl = pluginConfig.baseUrl || 'http://localhost:8888';
    
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      
      const response = await fetch(`${baseUrl}/search?q=test&format=json`, {
        method: 'HEAD',
        signal: controller.signal
      });
      
      clearTimeout(timeoutId);
      
      healthStatus = {
        lastCheck: now,
        isHealthy: response.ok,
        lastError: ''
      };
      
      return response.ok;
    } catch (err: any) {
      healthStatus = {
        lastCheck: now,
        isHealthy: false,
        lastError: err.message
      };
      
      log('warn', 'Health check failed', err.message);
      return false;
    }
  }

  /**
   * Build search URL with all parameters
   */
  function buildSearchUrl(params: {
    baseUrl: string;
    query: string;
    category: string;
    language: string;
    safesearch: number;
  }): string {
    const { baseUrl, query, category, language, safesearch } = params;
    
    let url = `${baseUrl.replace(/\/$/, '')}/search?` +
      `q=${encodeURIComponent(query)}&` +
      `format=json&` +
      `language=${language}`;

    // Add category if not general
    if (category !== 'general') {
      url += `&categories=${category}`;
    }

    // Add safesearch for general/news searches
    if (category === 'general' || category === 'news') {
      url += `&safesearch=${safesearch}`;
    }

    return url;
  }

  /**
   * Format search results into readable text
   */
  function formatResults(
    results: any[],
    query: string,
    formatResult: (result: any, idx: number) => string,
    data: any
  ): string {
    let text = '';

    // Add direct answer if available (prioritize for quick answers)
    if (data.answers && data.answers.length > 0) {
      const answer = typeof data.answers[0] === 'string' 
        ? data.answers[0] 
        : JSON.stringify(data.answers[0]);
      text += `💡 **Direct answer:**\n${answer}\n\n`;
    }

    // Add search results
    if (results.length === 0) {
      text += `No results found for "${query}".\n\n`;
      text += `Suggestions:\n`;
      text += `- Try different keywords\n`;
      text += `- Use more general terms\n`;
      text += `- Check spelling\n`;
      if (data.suggestions && data.suggestions.length > 0) {
        text += `\nRelated searches: ${data.suggestions.join(', ')}`;
      }
      return text;
    }

    text += `Found ${results.length} result${results.length !== 1 ? 's' : ''} for "${query}":\n\n`;
    
    results.forEach((result: any, idx: number) => {
      try {
        text += formatResult(result, idx);
      } catch (err) {
        // Skip malformed results
        log('warn', `Failed to format result ${idx}`, err);
      }
    });

    // Add suggestions if available
    if (data.suggestions && data.suggestions.length > 0) {
      text += `\n**Related searches:** ${data.suggestions.join(', ')}`;
    }

    return text;
  }

  /**
   * Perform fetch with retry logic
   */
  async function fetchWithRetry(url: string, options: RequestInit, retries: number): Promise<Response> {
    let lastError: Error | null = null;
    
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const response = await fetch(url, options);
        
        if (!response.ok && response.status >= 500 && attempt < retries) {
          throw new Error(`Server error: ${response.status}`);
        }
        
        return response;
      } catch (err: any) {
        lastError = err;
        
        if (attempt < retries) {
          const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
          log('warn', `Attempt ${attempt}/${retries} failed, retrying in ${delay}ms`, err.message);
          await sleep(delay);
        }
      }
    }
    
    throw lastError || new Error('All retry attempts failed');
  }

  /**
   * Generic search function - DRY principle
   * 
   * @param params - Search parameters
   * @returns Search results formatted as text
   */
  async function performSearch(params: SearchParams) {
    const { query, count, category, formatResult } = params;
    
    try {
      // Validate input
      const validatedQuery = validateQuery(query);
      
      // Get configuration with defaults
      const baseUrl = pluginConfig.baseUrl || 'http://localhost:8888';
      const maxResults = Math.min(Math.max(count || pluginConfig.maxResults || 10, 1), 100);
      const language = pluginConfig.language || 'en';
      const safesearch = pluginConfig.safesearch ?? 0;
      const timeout = (pluginConfig.timeout || 15) * 1000;
      const retries = pluginConfig.retries || 3;

      // Check cache first
      const cacheKey = getCacheKey(validatedQuery, category, maxResults);
      const cached = getCached(cacheKey);
      
      if (cached) {
        const text = formatResults(cached.results, validatedQuery, formatResult, cached);
        return {
          content: [{ type: 'text', text }]
        };
      }

      // Build search URL
      const searchUrl = buildSearchUrl({
        baseUrl,
        query: validatedQuery,
        category,
        language,
        safesearch
      });

      log('info', `Searching for: "${validatedQuery}" (category: ${category})`);

      // Perform search with timeout and retry
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);

      try {
        const response = await fetchWithRetry(searchUrl, {
          method: 'GET',
          headers: {
            'Accept': 'application/json',
            'User-Agent': 'OpenClaw/claw-search/1.3.0'
          },
          signal: controller.signal
        }, retries);

        clearTimeout(timeoutId);

        if (!response.ok) {
          throw new Error(`SearXNG returned ${response.status}: ${response.statusText}`);
        }

        const data: any = await response.json();
        
        if (!data || typeof data !== 'object') {
          throw new Error('Invalid response format from SearXNG');
        }

        const results = (data.results || []).slice(0, maxResults);
        
        // Cache the results
        setCache(cacheKey, { results, suggestions: data.suggestions, answers: data.answers });
        
        const text = formatResults(results, validatedQuery, formatResult, data);

        // Update health status on success
        healthStatus.isHealthy = true;
        healthStatus.lastError = '';

        return {
          content: [{ type: 'text', text }]
        };

      } finally {
        clearTimeout(timeoutId);
      }

    } catch (err: any) {
      // Detailed error messages
      let errorMsg = 'Search failed: ';
      
      if (err.name === 'AbortError') {
        errorMsg += `Request timeout after ${pluginConfig.timeout || 15} seconds. `;
        errorMsg += 'Try increasing the timeout in plugin config.';
      } else if (err.message.includes('fetch') || err.message.includes('ECONNREFUSED')) {
        errorMsg += `Cannot connect to SearXNG at ${pluginConfig.baseUrl || 'http://localhost:8888'}.\n\n`;
        errorMsg += 'Troubleshooting:\n';
        errorMsg += '1. Check if SearXNG is running: docker ps | grep searxng\n';
        errorMsg += '2. Start SearXNG: docker start searxng\n';
        errorMsg += '3. Check the baseUrl in plugin config\n';
        errorMsg += '4. Run: curl http://localhost:8888/search?q=test&format=json';
      } else if (err.message.includes('Invalid response')) {
        errorMsg += 'SearXNG returned invalid data. ';
        errorMsg += 'Make sure JSON API is enabled in SearXNG settings.';
      } else {
        errorMsg += err.message;
      }

      log('error', 'Search failed', err.message);

      return {
        content: [{ type: 'text', text: errorMsg }],
        isError: true
      };
    }
  }

  /**
   * Create a search tool from configuration
   * 
   * @param config - Tool configuration
   * @returns Tool registration object
   */
  function createSearchTool(config: SearchToolConfig) {
    const baseParams: any = {
      type: 'object',
      properties: {
        query: { 
          type: 'string', 
          description: 'Search query (max 500 characters)'
        },
        count: { 
          type: 'number', 
          description: 'Number of results (1-100)', 
          default: 10, 
          minimum: 1, 
          maximum: 100 
        }
      },
      required: ['query']
    };

    // Merge additional parameters if provided
    if (config.additionalParams) {
      Object.assign(baseParams.properties, config.additionalParams);
    }

    return {
      name: config.name,
      description: config.description,
      parameters: baseParams,
      async execute(_id: string, params: any) {
        // Auto-enhance query for search_repos
        let query = params.query;
        if (config.name === 'search_repos' && !query.includes('site:')) {
          // Smart platform detection
          const lowerQuery = query.toLowerCase();
          if (lowerQuery.includes('gitlab')) {
            query = `${query} site:gitlab.com`;
          } else if (lowerQuery.includes('bitbucket')) {
            query = `${query} site:bitbucket.org`;
          } else {
            // Default to GitHub (most common)
            query = `${query} site:github.com`;
          }
        }
        
        return performSearch({
          query: query,
          count: params.count,
          category: config.category,
          formatResult: config.formatResult
        });
      }
    };
  }

  /**
   * Search tool configurations
   * 
   * Adding a new search type:
   * 1. Add a new object to this array
   * 2. Specify name, description, and SearXNG category
   * 3. Provide a formatResult function
   * That's it! The factory pattern handles the rest.
   */
  const searchTools: SearchToolConfig[] = [
    // General web search
    {
      name: 'search',
      description: 'Search the web using your self-hosted SearXNG instance. Returns web results from multiple search engines.',
      category: 'general',
      formatResult: (result, idx) => {
        let text = `${idx + 1}. **${result.title}**\n`;
        text += `   ${result.url}\n`;
        if (result.content) {
          const snippet = result.content.substring(0, 200);
          text += `   ${snippet}${result.content.length > 200 ? '...' : ''}\n`;
        }
        return text + '\n';
      }
    },

    // News search
    {
      name: 'search_news',
      description: 'Search for news articles. NOTE: Chinese news coverage is limited. For better Chinese news results, consider using the "search" tool instead.',
      category: 'news',
      formatResult: (result, idx) => {
        let text = `${idx + 1}. **${result.title}**\n`;
        text += `   ${result.url}\n`;
        if (result.publishedDate) {
          try {
            const date = new Date(result.publishedDate);
            text += `   📅 ${date.toLocaleDateString()}\n`;
          } catch {
            // Skip invalid dates
          }
        }
        if (result.content) {
          text += `   ${result.content.substring(0, 200)}...\n`;
        }
        return text + '\n';
      }
    },

    // Image search
    {
      name: 'search_images',
      description: 'Search for images using your SearXNG instance. Returns image URLs and metadata.',
      category: 'images',
      formatResult: (result, idx) => {
        let text = `${idx + 1}. **${result.title || 'Untitled'}**\n`;
        text += `   🖼️  ${result.img_src || result.url}\n`;
        if (result.thumbnail_src) {
          text += `   📐 Thumbnail: ${result.thumbnail_src}\n`;
        }
        if (result.url && result.url !== result.img_src) {
          text += `   🌐 Source: ${result.url}\n`;
        }
        return text + '\n';
      }
    },

    // Video search
    {
      name: 'search_videos',
      description: 'Search for videos from YouTube, Vimeo, and other platforms. Returns video URLs and metadata.',
      category: 'videos',
      formatResult: (result, idx) => {
        let text = `${idx + 1}. **${result.title}**\n`;
        text += `   🎬 ${result.url}\n`;
        if (result.thumbnail) {
          text += `   📸 Thumbnail: ${result.thumbnail}\n`;
        }
        if (result.publishedDate) {
          try {
            const date = new Date(result.publishedDate);
            text += `   📅 ${date.toLocaleDateString()}\n`;
          } catch {
            // Skip invalid dates
          }
        }
        if (result.content) {
          text += `   ${result.content.substring(0, 150)}...\n`;
        }
        return text + '\n';
      }
    },

    // Code/Repository search
    {
      name: 'search_repos',
      description: 'Search for code repositories. Automatically detects platform: GitHub (default), GitLab (if query contains "gitlab"), or Bitbucket (if query contains "bitbucket"). Site operator is added internally.',
      category: 'general',
      formatResult: (result, idx) => {
        let text = `${idx + 1}. **${result.title}**\n`;
        text += `   💻 ${result.url}\n`;
        if (result.content) {
          text += `   ${result.content.substring(0, 200)}...\n`;
        }
        return text + '\n';
      }
    },

    // Quick answer
    {
      name: 'quick_answer',
      description: 'Get a direct answer to a factual question. Best for "what is", "who is", "when did" type questions.',
      category: 'general',
      formatResult: (result, idx) => {
        let text = `${idx + 1}. ${result.title}\n`;
        text += `   ${result.url}\n`;
        if (result.content) {
          text += `   ${result.content.substring(0, 300)}...\n`;
        }
        return text + '\n';
      }
    }
  ];

  /**
   * Register all search tools
   */
  searchTools.forEach(config => {
    api.registerTool(createSearchTool(config));
  });

  /**
   * Register health check tool
   */
  api.registerTool({
    name: 'search_health',
    description: 'Check the health status of the SearXNG search instance. Use this to diagnose search issues.',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    async execute() {
      const baseUrl = pluginConfig.baseUrl || 'http://localhost:8888';
      
      try {
        const isHealthy = await checkHealth();
        
        let text = `🔍 **SearXNG Health Check**\n\n`;
        text += `URL: ${baseUrl}\n`;
        text += `Status: ${isHealthy ? '✅ Healthy' : '❌ Unhealthy'}\n`;
        text += `Last Check: ${new Date(healthStatus.lastCheck).toLocaleString()}\n`;
        
        if (healthStatus.lastError) {
          text += `Last Error: ${healthStatus.lastError}\n`;
        }
        
        text += `\n**Cache Stats:**\n`;
        text += `- Cached queries: ${searchCache.size}\n`;
        
        return {
          content: [{ type: 'text', text }]
        };
      } catch (err: any) {
        return {
          content: [{ 
            type: 'text', 
            text: `❌ Health check failed: ${err.message}` 
          }],
          isError: true
        };
      }
    }
  });

  log('info', 'claw-search v1.3.0 loaded with 7 tools');
}
