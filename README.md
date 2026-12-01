# @qore-games/minetric

TypeScript client for the [Minetric](https://minetric.com) API. No dependencies, runs anywhere with `fetch`.

```sh
npm install @qore-games/minetric
```

```ts
import { MinetricClient } from '@qore-games/minetric'

const minetric = new MinetricClient({ apiKey: process.env.MINETRIC_API_KEY! })

minetric.track({
  type: 'player.joined',
  player: { id: uuid, name: 'Notch' },
  data: { host: 'pixelwren.lanternfall.example', ip, auth: 'authenticated' },
})

const { partners } = await minetric.partners()
const player = await minetric.player(uuid) // null if Minetric hasn't seen them
const claim = await minetric.claim(uuid)   // give the reward only if claim.status === 'claimed'

await minetric.close() // sends what's queued
```

Events are sent in batches and retried with their ids, so nothing counts twice. Keep the API key on your servers.

API reference: [minetric.com/docs/api](https://minetric.com/docs/api)

MIT · [Qore Games](https://qore.games)
