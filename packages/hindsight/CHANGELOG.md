# Changelog

## 0.1.1

A transient failure while saving a conversation now gets one retry within the original deadline. The retry reuses the same destination and message IDs so Hindsight can recognize an exchange it already stored.

Optional recall uses the default query when the latest input is a framework or imported message. Discovery settings are unchanged.
