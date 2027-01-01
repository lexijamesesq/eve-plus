# Changelog

## 0.2.1

Save the opening exchange when eve adds a connection catalog before the first request. The provider still verifies the original message and scope before saving.

## 0.2.0

Opt into live suggestions between model calls and recovery of failed saves across sessions. The default slot still captures completed turns only. Optional recall retries transient failures. Selected tools can also retain inline results.

## 0.1.1

A transient failure while saving a conversation now gets one retry within the original deadline. The retry reuses the same destination and message IDs so Hindsight can recognize an exchange it already stored.

Optional recall uses the default query when the latest input is a framework or imported message. Discovery settings are unchanged.
