## What and why

<!-- One or two sentences: what this PR changes and why. The Linear issue is in the branch name. A release PR from stage lists the issues it carries instead; each passed testing on stage. A hotfix says why it can't wait for a release. -->

## Testing

<!-- What you ran and what it showed: commands, test counts, manual checks and where (local, or stage once merged there). "Not tested" is allowed with the reason; an empty section isn't. -->

## Risk

<!-- What could break, for whom, and how we would notice. For a contract change, name the other services it affects (Beacon, Virgo, Sirius, the tracker, Kafka, ClickHouse) and the deploy order. -->

## How to revert

<!-- "Revert this PR" is enough when it is. Otherwise the extra steps: migrations, provisioner changes, data fixes, flags. -->

## Postman and Grafana

- Endpoints: <!-- The endpoints added, changed or removed, and whether the Postman collection is updated in this PR; or "none". -->
- Metrics and dashboards: <!-- The metrics and Grafana dashboards added or changed, and the panel for each new metric; or "none". -->
