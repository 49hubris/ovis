### Changed
- Relay mux hot paths avoid per-frame `DataView` and array allocations, reuse FIFO queues and
  stream ID lookups, skip redundant `OPEN` frame serialization, and avoid unnecessary frame buffer
  copies on the wire boundary.
