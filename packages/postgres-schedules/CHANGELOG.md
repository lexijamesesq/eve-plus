# Changelog

## 0.1.0

Schedule one-time callbacks on self-hosted eve with PostgreSQL. A scoped clock picks up overdue work after restart. Concurrent ticks share a durable claim and rejected deliveries retry with the original occurrence ID.
