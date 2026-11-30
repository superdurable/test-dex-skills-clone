Our company wants a travel assistant that employees chat with. Each employee has one conversation that can last for years.

- The assistant is a language model that answers in text and may use tools: search flights, read the travel policy, book a flight, and cancel a booking. Booking and cancelling charge or credit the company card. Each needs the employee's explicit approval of that exact request before it runs, and must never run twice. The booking service may time out after booking, and it accepts a reference chosen by the caller. It treats repeated calls with the same reference as one request.
- The employee can send further messages while the assistant is still working. They are answered in the order sent, after the current answer.
- The employee can press Stop. The current answer ends at once, but a booking or cancellation that has already started finishes, and its result is kept.
- Conversations reach tens of thousands of messages. The full history must stay readable page by page, but the model only receives a summary plus the recent messages.
- The employee's screen shows the answer while it is being written. After a reload, it shows the full saved history, any approval that is waiting, and messages the employee sent that are still waiting.
- Each employee can switch between a fast and a careful model. The switch applies from the next answer.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
