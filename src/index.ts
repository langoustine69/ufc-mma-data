import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';

const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/mma/ufc';

const agent = await createAgent({
  name: 'ufc-mma-data',
  version: '1.0.0',
  description: 'Live UFC/MMA data: events, fight results, rankings, fighter stats. Powered by ESPN.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch JSON from ESPN API ===
async function fetchJSON(url: string) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'UFC-MMA-Data-Agent/1.0' }
  });
  if (!response.ok) throw new Error(`ESPN API error: ${response.status}`);
  return response.json();
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of the latest UFC event - try before you buy',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const data = await fetchJSON(`${ESPN_BASE}/scoreboard`);
    const latestEvent = data.events?.[0];
    if (!latestEvent) {
      return { output: { message: 'No current UFC events', fetchedAt: new Date().toISOString() } };
    }
    
    const fightCount = latestEvent.competitions?.length || 0;
    const completedFights = latestEvent.competitions?.filter(
      (c: any) => c.status?.type?.completed
    ).length || 0;
    
    return {
      output: {
        event: {
          name: latestEvent.name,
          shortName: latestEvent.shortName,
          date: latestEvent.date,
          venue: latestEvent.venues?.[0]?.fullName,
          location: latestEvent.venues?.[0]?.address,
          status: latestEvent.status?.type?.description,
        },
        summary: {
          totalFights: fightCount,
          completedFights,
          inProgress: latestEvent.status?.type?.state === 'in'
        },
        fetchedAt: new Date().toISOString(),
        dataSource: 'ESPN UFC API (live)'
      }
    };
  },
});

// === PAID ENDPOINT 1 ($0.001): Events/Scoreboard ===
addEntrypoint({
  key: 'events',
  description: 'Get current and recent UFC events with fight cards',
  input: z.object({}),
  price: { amount: 1000 },
  handler: async () => {
    const data = await fetchJSON(`${ESPN_BASE}/scoreboard`);
    
    const events = data.events?.map((event: any) => ({
      id: event.id,
      name: event.name,
      shortName: event.shortName,
      date: event.date,
      venue: event.venues?.[0]?.fullName,
      location: event.venues?.[0]?.address,
      status: event.status?.type?.description,
      fightsCount: event.competitions?.length || 0,
      broadcasts: event.competitions?.[0]?.broadcasts?.[0]?.names || []
    })) || [];
    
    return {
      output: {
        events,
        count: events.length,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 2 ($0.002): Rankings ===
addEntrypoint({
  key: 'rankings',
  description: 'Get UFC rankings - P4P and division rankings with fighter details',
  input: z.object({
    division: z.enum(['all', 'pound-for-pound', 'heavyweight', 'light-heavyweight', 'middleweight', 
      'welterweight', 'lightweight', 'featherweight', 'bantamweight', 'flyweight',
      'womens-pound-for-pound', 'womens-bantamweight', 'womens-flyweight', 'womens-strawweight'])
      .optional()
      .default('all')
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const data = await fetchJSON(`${ESPN_BASE}/rankings`);
    
    let rankings = data.rankings || [];
    
    if (ctx.input.division !== 'all') {
      rankings = rankings.filter((r: any) => 
        r.type?.toLowerCase().includes(ctx.input.division.toLowerCase()) ||
        r.name?.toLowerCase().includes(ctx.input.division.replace(/-/g, ' ').toLowerCase())
      );
    }
    
    const formattedRankings = rankings.map((division: any) => ({
      name: division.name,
      type: division.type,
      fighters: division.ranks?.slice(0, 15).map((rank: any) => ({
        rank: rank.current,
        trend: rank.trend,
        name: rank.athlete?.displayName,
        nickname: rank.athlete?.nickname,
        record: rank.recordSummary,
        country: rank.athlete?.citizenshipCountry,
        headshot: rank.athlete?.headshot,
        age: rank.athlete?.age,
        titleDefenses: rank.defenses
      })) || []
    }));
    
    return {
      output: {
        rankings: formattedRankings,
        divisionsReturned: formattedRankings.length,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 3 ($0.002): Event Results ===
addEntrypoint({
  key: 'event-results',
  description: 'Get detailed fight results for a UFC event',
  input: z.object({
    eventId: z.string().optional().describe('Event ID (leave empty for latest event)')
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const data = await fetchJSON(`${ESPN_BASE}/scoreboard`);
    
    let event = data.events?.[0];
    if (ctx.input.eventId) {
      event = data.events?.find((e: any) => e.id === ctx.input.eventId) || event;
    }
    
    if (!event) {
      return { output: { error: 'No event found', fetchedAt: new Date().toISOString() } };
    }
    
    const fights = event.competitions?.map((fight: any) => {
      const fighter1 = fight.competitors?.[0];
      const fighter2 = fight.competitors?.[1];
      
      return {
        weightClass: fight.type?.abbreviation,
        status: fight.status?.type?.description,
        round: fight.status?.period,
        time: fight.status?.displayClock,
        fighter1: {
          name: fighter1?.athlete?.fullName,
          country: fighter1?.athlete?.flag?.alt,
          record: fighter1?.records?.[0]?.summary,
          winner: fighter1?.winner || false,
          score: fighter1?.linescores?.[0]?.value
        },
        fighter2: {
          name: fighter2?.athlete?.fullName,
          country: fighter2?.athlete?.flag?.alt,
          record: fighter2?.records?.[0]?.summary,
          winner: fighter2?.winner || false,
          score: fighter2?.linescores?.[0]?.value
        },
        method: fight.details?.find((d: any) => 
          d.type?.text?.includes('Winner') || d.type?.text === 'Results'
        )?.type?.text
      };
    }) || [];
    
    return {
      output: {
        event: {
          id: event.id,
          name: event.name,
          date: event.date,
          venue: event.venues?.[0]?.fullName,
          location: event.venues?.[0]?.address,
          status: event.status?.type?.description
        },
        fights,
        totalFights: fights.length,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 4 ($0.003): Fighter Search ===
addEntrypoint({
  key: 'fighter-search',
  description: 'Search for UFC fighters from rankings and recent events',
  input: z.object({
    query: z.string().describe('Fighter name to search')
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const query = ctx.input.query.toLowerCase();
    
    // Search in rankings
    const rankingsData = await fetchJSON(`${ESPN_BASE}/rankings`);
    const results: any[] = [];
    
    for (const division of rankingsData.rankings || []) {
      for (const rank of division.ranks || []) {
        const name = rank.athlete?.displayName?.toLowerCase() || '';
        const nickname = rank.athlete?.nickname?.toLowerCase() || '';
        
        if (name.includes(query) || nickname.includes(query)) {
          results.push({
            name: rank.athlete?.displayName,
            nickname: rank.athlete?.nickname,
            division: division.name,
            rank: rank.current,
            record: rank.recordSummary,
            country: rank.athlete?.citizenshipCountry,
            age: rank.athlete?.age,
            headshot: rank.athlete?.headshot,
            titleDefenses: rank.defenses,
            hasTitle: rank.hasAccolade
          });
        }
      }
    }
    
    // Also search recent events
    const eventsData = await fetchJSON(`${ESPN_BASE}/scoreboard`);
    for (const event of eventsData.events || []) {
      for (const fight of event.competitions || []) {
        for (const competitor of fight.competitors || []) {
          const name = competitor.athlete?.fullName?.toLowerCase() || '';
          if (name.includes(query) && !results.find(r => r.name?.toLowerCase() === name)) {
            results.push({
              name: competitor.athlete?.fullName,
              nickname: null,
              division: fight.type?.abbreviation,
              rank: null,
              record: competitor.records?.[0]?.summary,
              country: competitor.athlete?.flag?.alt,
              age: null,
              headshot: null,
              recentEvent: event.shortName
            });
          }
        }
      }
    }
    
    return {
      output: {
        query: ctx.input.query,
        results,
        count: results.length,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 5 ($0.005): Full Report ===
addEntrypoint({
  key: 'full-report',
  description: 'Comprehensive UFC report: latest event + P4P rankings + recent activity',
  input: z.object({}),
  price: { amount: 5000 },
  handler: async () => {
    const [eventsData, rankingsData] = await Promise.all([
      fetchJSON(`${ESPN_BASE}/scoreboard`),
      fetchJSON(`${ESPN_BASE}/rankings`)
    ]);
    
    const latestEvent = eventsData.events?.[0];
    const p4pRankings = rankingsData.rankings?.find((r: any) => r.type === 'pound-for-pound');
    const womensP4P = rankingsData.rankings?.find((r: any) => r.type === 'womens-pound-for-pound');
    
    const mainEventFight = latestEvent?.competitions?.find((c: any) => 
      c.format?.regulation?.periods === 5 // Championship/main event is 5 rounds
    ) || latestEvent?.competitions?.[latestEvent.competitions.length - 1];
    
    return {
      output: {
        latestEvent: {
          name: latestEvent?.name,
          date: latestEvent?.date,
          venue: latestEvent?.venues?.[0]?.fullName,
          location: latestEvent?.venues?.[0]?.address,
          status: latestEvent?.status?.type?.description,
          mainEvent: mainEventFight ? {
            fighter1: mainEventFight.competitors?.[0]?.athlete?.fullName,
            fighter2: mainEventFight.competitors?.[1]?.athlete?.fullName,
            weightClass: mainEventFight.type?.abbreviation,
            result: mainEventFight.status?.type?.description
          } : null,
          totalFights: latestEvent?.competitions?.length || 0
        },
        p4pRankings: {
          men: p4pRankings?.ranks?.slice(0, 10).map((r: any) => ({
            rank: r.current,
            name: r.athlete?.displayName,
            record: r.recordSummary
          })) || [],
          women: womensP4P?.ranks?.slice(0, 10).map((r: any) => ({
            rank: r.current,
            name: r.athlete?.displayName,
            record: r.recordSummary
          })) || []
        },
        divisions: rankingsData.rankings?.length || 0,
        fetchedAt: new Date().toISOString(),
        dataSource: 'ESPN UFC API (live)'
      }
    };
  },
});

// === ANALYTICS ENDPOINTS ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({
    windowMs: z.number().optional().describe('Time window in ms')
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { error: 'Analytics not available', payments: [] } };
    }
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return { 
      output: { 
        ...summary,
        outgoingTotal: summary.outgoingTotal.toString(),
        incomingTotal: summary.incomingTotal.toString(),
        netTotal: summary.netTotal.toString(),
      } 
    };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({
    windowMs: z.number().optional(),
    limit: z.number().optional().default(50)
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { transactions: [] } };
    }
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

// Serve icon
app.get('/icon.png', async (c) => {
  try {
    const icon = await Bun.file('./icon.png').arrayBuffer();
    return new Response(icon, { headers: { 'Content-Type': 'image/png' } });
  } catch {
    return c.text('Icon not found', 404);
  }
});

// ERC-8004 registration file
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.RAILWAY_PUBLIC_DOMAIN 
    ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    : 'https://ufc-mma-data-production.up.railway.app';
  
  return c.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "ufc-mma-data",
    description: "Live UFC/MMA data agent: events, fight results, rankings, fighter stats. 1 free + 5 paid endpoints. Powered by ESPN.",
    image: `${baseUrl}/icon.png`,
    services: [
      { name: "web", endpoint: baseUrl },
      { name: "A2A", endpoint: `${baseUrl}/.well-known/agent.json`, version: "0.3.0" }
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ["reputation"]
  });
});

const port = Number(process.env.PORT ?? 3000);
console.log(`UFC MMA Data Agent running on port ${port}`);

export default { port, fetch: app.fetch };
