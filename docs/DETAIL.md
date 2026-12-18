Pair a Dial desk device with this Harness over the LAN: the device screen shows the session list, one session's live detail, the exact token usage and the streaming status. Sessions waiting for a human answer or an approval are marked as such, and the device can answer them — the web console can answer the same request too.

The owner approves pairing and manages bound devices on the **Dial connector section of the Settings panel**: pending requests can be approved by their 6-digit code, bound devices can be revoked, and discovered devices on the LAN can be invited to pair.

Each device authenticates with its own Bearer token; the host stores only the token hash, and every device endpoint accepts paired devices only. Disabling the plugin removes the settings section, the device endpoints and the UDP discovery socket; the credential records of paired devices stay in the credential store.
