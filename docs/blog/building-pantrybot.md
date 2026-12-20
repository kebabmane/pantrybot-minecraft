# Building PantryBot


The test for PantryBot wasn’t whether it could beat Minecraft. It was whether there would be bread in the chest when we logged back in.

I wanted a helper that lived in our family’s survival world. It would join as an ordinary player, get hungry, plant wheat, make tools, and take a job over an in-game whisper. If nobody was around, it could do something useful instead of waiting for another prompt. If we asked it to stop, it needed to stop even if a job was half done.

That sounded like a project about choosing the right language model. It turned out to be mostly about what happens *between* model calls.

## Give the model a job, not a keyboard

PantryBot builds on [minecraft-agent-harness](https://github.com/yc-software/minecraft-agent-harness) and [Mineflayer](https://github.com/PrismarineJS/mineflayer). Mineflayer supplies the body. The model sees a structured observation—health, food, inventory, nearby blocks and entities, and outstanding jobs—and chooses from game tools. It can ask to harvest or craft; it doesn’t write a script to do it. We also had to pin and patch parts of the protocol stack to run against our Java server without downgrading it.

A job is different from a chat message that happened to be in the context window. A SQLite mailbox keeps incoming requests across restarts. Separate work memory holds the active job, deferred work and standing goals, like keeping food in the chest. The model can still lose the thread of a conversation, but it doesn’t have to reconstruct its entire to-do list from one.

For the resident setup, we left shell tools and operator powers out, kept the provider credential in a separate relay, and put the STOP rule in code. That’s a boundary, not a promise that the bot can’t make a mess. It can still make bad choices with legitimate tools. In fact, one of the first problems was the opposite: it was following our rules too well. We’d told it to harvest only four crop squares. It was faithfully waiting for those four plants to grow when the job was to keep people fed. We removed the arbitrary crop rule and kept the protections that actually mattered, such as avoiding moves that trample farmland.

## The slowest thing wasn’t walking

Our read-only dashboard made this visible. It put actions, model timing, token usage and in-game state in one place, so we could tell whether PantryBot was walking somewhere, waiting for a reply from the model, or stuck. The live dashboard is household-only; the useful thing to share is how the two fit together, not a feed from our world.

In an early observation window, ordinary model calls took about two and a half seconds, and the median family reply was around six seconds. Some replies took more than two minutes. The slow ones lined up with *compaction*: the SDK was asking the model to summarise old conversation to make room for new messages. It kept so much recent history that the shortened session filled up again quickly. Worse, a cut-off summary could be saved as though it were complete, dropping the next steps at the end.

We kept a smaller slice of recent history, backed off repeated compaction, and rejected truncated summaries at the streaming boundary. The first fix we tried was in the wrong place: the SDK settled on stream events, not the result function we’d patched. Our project notes recorded compaction dropping from roughly 45–60 seconds to about 13 seconds after the changes. Those are observations from one deployment, not a controlled model benchmark.

We also tried separate planning and action settings. In our setup, that correlated with poor prompt-cache reuse even when the requests looked similar. Aligning the model and reasoning settings gave us much better reuse. That was useful, but it didn’t answer the harder question: why were we making so many calls at all?

## A tool should finish something

Leading an animal made the problem obvious. PantryBot would take a few steps, then ask the model whether the animal was still following. The movement often took less than a second. The decision about taking the next few steps took longer. We gave the tool responsibility for walking and checking on the animal; the model still chose which animal to lead and where to take it.

The same idea gave us *recipes*. Not Minecraft crafting recipes, but small, named lists of existing tool calls. If a bread-restocking routine works, the bot can save it and run it again. The steps are checked again at execution time and the routine stops on failure. That’s a less flexible idea than [Voyager](https://arxiv.org/abs/2305.16291)’s library of generated programs, and deliberately so: a recipe doesn’t get new capabilities just because it was saved.

Across two observed periods, the project notes recorded model calls falling from 9.7 to 6.8 per minute and average prompt size from about 56,000 to 38,000 tokens. Several changes landed together, so those numbers aren’t a clean estimate of what any one tool saved. The lesson was simpler: moving the little checks into code meant we didn’t have to ask the model about each one.

## The wheat that passed every test

Harvesting sometimes broke the crop and left the wheat on the ground. A new animal-leading tool failed on its first live try for the same reason. Both loaded the pathfinder dynamically and looked for its goals on the wrong export object. The tests supplied a pretend pathfinder with exactly the shape the code expected. They proved the logic worked with the pretend version, not that the real package could be loaded.

We fixed the import and tested it with the actual dependency. One early sample went from six pickups out of thirteen harvests to a later streak of twenty-seven out of twenty-seven. That didn’t mean farming was solved. It meant we had a test for the particular mistake the mocks had hidden.

Another bug had the opposite flavour: a protection correctly refused a game write outside an active action, but the refusal threw inside the network handler and disconnected the bot. It would reconnect underground and repeat the whole thing. The fix kept the refusal and changed what happened next: drop the write and log it rather than bring down the connection. Refusing an action and recovering from the refusal are two different jobs.

## A creeper doesn’t wait for inference

A slow decision is one thing when you’re choosing where to plant wheat. It’s another when something hostile is already next to you. PantryBot now has a deterministic reflex loop for immediate decisions like fleeing and eating. It uses the same guarded tools and respects STOP. The model gets told what happened afterward rather than being asked to approve each reaction.

Review caught a nice example of why that separation matters: an early version could consume pending player messages while it checked whether a reflex could run. A mob turning up at the wrong time could make a family request disappear. The reflex didn’t need the mailbox in the first place.

We also saved recent deaths so the model could factor them into later trips. One of the least useful instructions I gave the bot was to go back for a cow after it had just died trying to get there. It died again. Improving survival was worth more than shaving time off a decision: dying meant dropping everything, walking back, and starting over.

## From one helper to several

Later, we experimented with separate farming, mining and guard roles. Giving each bot a job made it easier to see whether it was doing useful work, but it also introduced a problem the single bot couldn’t have: they could spend time asking each other what to do, or fill family chat with their own coordination. We split bot-to-bot traffic from public chat, made the bots stick to their own roles, and taught them to give up on a fruitless search instead of repeating it indefinitely. A second bot is only useful if it can get on with a different job.

The pieces I’d keep if I built another agent are the durable inbox, the tools that verify their own results, and the dashboard that shows where time went. I’d also start with a test against the real dependency sooner. None of that makes for as impressive a demo as a bot building a castle. But in one seven-hour stretch, the shared chest stayed between eight and thirteen loaves. For this project, that was the right thing to measure.

*PantryBot was built with AI coding assistance, including substantial engineering work with Claude Code. The timings and counts above are from our early project notes, not benchmarks on a clean install.*
