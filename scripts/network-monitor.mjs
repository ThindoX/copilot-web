import { LocalWebSocket } from "../lib/ws-client.mjs"

async function monitorNetwork() {
  const res = await fetch(`http://127.0.0.1:29230/json/list`)
  const targets = await res.json()
  const copilotTab = targets.find(t => t.url.includes("copilot.cloud.microsoft"))
  
  if (!copilotTab) {
    console.error("Copilot tab not found")
    return
  }

  const ws = new LocalWebSocket(copilotTab.webSocketDebuggerUrl)
  await ws.connect()
  
  // Enable Domains
  ws.send(JSON.stringify({ id: 1, method: "Network.enable" }))
  ws.send(JSON.stringify({ id: 2, method: "Page.enable" }))
  ws.send(JSON.stringify({ id: 3, method: "Network.setCacheDisabled", params: { cacheDisabled: true } }))
  ws.send(JSON.stringify({ id: 4, method: "Network.enable", params: { maxTotalBufferSize: 10000000, maxResourceBufferSize: 5000000 } }))
  
  console.log("Listening for network activity...")

  ws.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(ev.data)
      // Log EVERYTHING to find the Chathub
      console.log(`Msg: ${JSON.stringify(msg).substring(0, 100)}`)
      
      if (msg.method === "Network.responseReceived") {
        console.log(`Network response: ${msg.params.requestId} -> ${msg.params.response.url}`)
      } else if (msg.method === "Network.webSocketFrameReceived") {
        console.log(`WS Frame Received: ${msg.params.requestId}, ${msg.params.response.payloadData} `)
      } else if (msg.method === "Network.webSocketFrameSent") {
        console.log(`WS Frame Sent: ${msg.params.requestId}, ${msg.params.response.payloadData} `)
      }
    } catch (e) {
    }
  })
}

monitorNetwork().catch(console.error)
