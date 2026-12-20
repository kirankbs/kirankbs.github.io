---
title: "Your Databricks driver heap is too big"
date: "December 21, 2026"
readTime: "11 min read"
excerpt: "Three long-running streaming jobs kept losing their driver. No OutOfMemoryError, no heap leak, live heap flat at 2 GB. The driver was paging, and the fix was a smaller heap."
tags: ["Databricks", "Structured Streaming", "JVM", "Memory", "Incident Analysis"]
heroImage: "/images/databricks-driver-heap-too-big-hero.png"
---


This is the last line one of our streaming drivers wrote before Databricks killed it:

```
Pause Full (System.gc()) 4653M->2027M 327069ms
```

A full garbage collection took 327 seconds to get the heap down to 2 GB of live objects. Databricks' driver watchdog gives up after 300 seconds of silence, so the next thing in stderr was `Hard killed Driver ... after unresponsive for 300 seconds`. The job UI said what it always says: "The driver has been killed unexpectedly and is restarting. This is likely because it ran out of memory or exhausted other resources."

I spent weeks treating that sentence as a lead. It isn't one. The driver hadn't run out of heap. It never threw an `OutOfMemoryError`, and there was no leak in the Java heap. The heap was too big for the machine it was on, so the operating system had moved part of it to swap. A full GC has to touch every page of the heap, so it read the whole thing back from disk.

The fix was to give the driver *less* heap.

---

## Three jobs, one disease

All three are continuous Structured Streaming jobs on single-node job clusters, DBR 17.3 LTS (Spark 4.0, JDK 17). Single node means there are no workers: the driver runs the tasks too.

- An inference stream on a D4s_v3 (4 cores, 16 GB). A stateful step plus a pandas batch processor in `foreachBatch`. It died every 40 to 50 hours.
- An IoT anomaly-detection stream, same VM size. Feature windows, per-device models through `applyInPandas`, and an alert state machine, all on one driver. It died after 4 to 6 days.
- An ingestion job with 7 streams on a D8s_v3 (8 cores, 32 GB). It ran for 14.6 days and then died the same way. Its earlier runs had shown the same climb, but a deploy restarted them before they reached the end.

I started where everyone starts: heap usage in the compute metrics, the Storage tab, executor logs around the crash. GC was getting worse before each death, and that looked like a leak.

Then I looked at the heap *after* full GCs instead of the peaks. On all three jobs that floor was flat for the whole run: 1.1 to 2.5 GB on the inference stream over nine days, 2.1 to 2.7 GB on the ingestion job over fourteen. A Java heap leak shows up as a rising floor. These floors weren't rising.

---

## Where the memory actually goes on a single node

On a 16 GB D4s_v3, about 4.3 GB is used outside Spark's container by the OS and Databricks daemons. The container gets 10.83 GiB. Here's what lives inside it:

| Inside the 10.83 GiB container | Size |
|---|---|
| Driver JVM heap, reserved up front (`-Xms` = `-Xmx`) | 7.67 GiB |
| Driver JVM non-heap (from NMT: metaspace 0.74, GC structures 0.31, code cache 0.26, the rest) | ~1.5 GiB |
| Chauffeur, a second Databricks JVM on the driver | 1.25 to 1.85 GB |
| Python: REPLs and UDF workers | 1.8 to 4.4 GB, per batch |

Add it up and demand is over the limit from the first hour. With no `spark.driver.memory` set, Databricks sizes the heap to the VM and not to the job. On the 32 GB D8s_v3 the default is about 20 GB, for a live set of 2 to 2.7 GB.

The Python number is the one people forget. Process-tree metrics (more on those below) showed our Python processes swinging between 1.8 and 4.4 GB from batch to batch. pandas UDFs, Arrow buffers and the task's own REPL all live outside the JVM and compete for the same container.

---

## Why 2 GB of live data ends up as 7.67 GB resident

If the live set is 2 GB, why does the heap need more than 2 GB of RAM? Because it doesn't stay at the live set. These drivers run ParallelGC (Databricks sets `-XX:+UseParallelGC`), the heap is committed in full at start-up, and allocation sweeps through all of it:

- Young collections promote short-lived objects that happened to be alive at the wrong moment. Old gen fills with garbage that only a full GC will remove. On the ingestion job, old gen grew from 3.2 to 13.7 GB in about two hours, roughly 5 GB an hour of promoted garbage, with a live set of 2 to 3 GB.
- Every page the allocator touches becomes resident. Given enough time, that's the whole heap.
- The JVM doesn't give committed heap back to the OS. `-Xms` equals `-Xmx`, so there's nothing to shrink to.

So the heap's resident size moves towards its maximum no matter how small the live set is. On a node where heap plus everything else is bigger than the container, the kernel moves the cold pages somewhere. Those pages are usually heap.

Then Spark's ContextCleaner calls `System.gc()` every 30 minutes to clean up shuffle and broadcast state. On 17.3 Databricks sometimes skips that call, which is a story for another post. A full GC marks and compacts the whole heap, so every swapped-out page has to come back in. That is what a 327-second pause is.

---

## Proving it was paging

This was the test that convinced me. Two copies of the inference stream ran side by side as shadows, with the same code and the same start time. One kept the default heap and the other had `spark.driver.memory 5g`:

| | default 7.67 GiB heap | 5 GiB heap |
|---|---|---|
| live heap after full GC | ~2 GB | ~2 GB |
| full GCs | 156 | 805 |
| median full GC | 70 s | 4 s |
| p90 full GC | 139 s | |
| longest full GC | 327 s, driver killed | 11 s |

The live heap was the same on both, so the GC work per collection was the same too. The smaller heap ran five times as many full GCs, because it fills faster, and each one took a seventeenth of the time. The only difference left is where the pages were: in RAM or in swap.

The second proof is iowait. `system.compute.node_timeline` records CPU iowait per minute. On the IoT stream's original driver, 57% of the minutes with iowait of 20% or more fell inside a full GC. Median iowait was 25.8% during full GCs and 1.1% outside them. A collector that's only working through a big heap doesn't wait on disk. One that's reading the heap back from swap does.

Swap percentage on its own didn't separate dying drivers from healthy ones. Earlier ingestion runs averaged 77 to 99% swap a day for 200 to 320 hours with iowait at 0.6 to 1.6%, and they didn't die. What separated them was iowait: a dying driver is actively paging and a healthy one isn't. The 14.6-day run that did die ended with a young GC of 62 s and then a full GC of 226 s (13.3 GB down to 4.8 GB).

---

## The fix, one change at a time

On the IoT stream we changed one thing at a time, each change on a shadow copy of production. The numbers below are all taken at the same driver age, 22 hours:

| Step | demand vs container | driver JVM in swap | longest full GC | unresponsive events | feature window p50 |
|---|---|---|---|---|---|
| original | 3.11 GiB over | 3.07 GiB | 138 s | 16 | 89.7 s |
| + read each window once | 2.77 GiB over | 2.72 GiB | 159 s | 1 | 45.4 s |
| + 8 shuffle partitions | 2.41 GiB over | 3.01 GiB | 104 s | 1 | 41.1 s |
| + 5 GB heap | **0.52 GiB under** | 0.19 GiB | **6 s** | 0 | 38.7 s |

The code fixes made the job faster. The first one, reading each feature window once instead of 20 times, gets its own post. None of them got the driver out of swap. Only the heap change did, because that's the only change that made demand fit the container.

The heap setting is one line in the job cluster's `spark_conf`:

```yaml
new_cluster:
  spark_version: 17.3.x-scala2.13
  node_type_id: Standard_D4s_v3
  num_workers: 0
  spark_conf:
    spark.master: "local[*, 4]"
    spark.databricks.cluster.profile: singleNode
    spark.driver.memory: "5g"
```

Databricks honours it. The driver's command line shows `-Xmx` at 5 GiB instead of 7.67.

Production after both changes (the scan fix plus the 5 GB heap), 56 hours in:

- feature windows 44 to 58 s, down from about 100 s
- 2 to 3 full GCs an hour, the longest 4.9 s
- live heap after full GC flat at 1.4 to 2.6 GB
- swap at 43% and levelling off; earlier drivers reached 90% and more
- output unchanged: 45,940 of 45,947 feature rows identical to the old code on the same windows; the 7 that differ came from devices that uploaded 30 to 40 minutes late

---

## How big should the heap be?

The heuristic that worked for us is about three times the live heap after full GC. That's enough room that ParallelGC isn't collecting all the time, and small enough that the heap stays in RAM next to Python, the chauffeur and the JVM's own non-heap memory.

- IoT stream: live floor 1.4 to 2.6 GB on the fixed code, so 5 GB.
- Inference stream: live around 2 GB, so 5 GB.
- Ingestion job: live 2.1 to 2.7 GB on a 20 GB default heap, so 8 GB. That change is prepared and hasn't shipped yet, so I don't have its numbers.

Do the arithmetic for the rest of the container before you settle on the heap. Heap plus about 1.5 GiB of JVM non-heap plus about 1.9 GB of chauffeur plus your Python peak has to fit in the container with some room to spare. If it doesn't, the heap isn't your only problem: you need a bigger VM or less Python on the driver.

Don't overcorrect. I haven't tested how low it can go. A heap close to the live set makes ParallelGC run back-to-back full GCs that each free very little, and then you've traded paging for GC thrashing.

---

## What it doesn't fix

A smaller heap fixed the GC pauses. It didn't stop everything from growing. Even on the 5 GB IoT driver, total demand kept rising by about 0.25 GiB a day. By 99 hours that driver was 0.39 GiB over the container again, and growing slowly.

None of that growth was Java heap. It was direct memory: Netty and NIO buffers outside the heap. Underneath were leaks: three in the runtime, which we proved with heap dumps, and on the inference stream a separate ~3 MB per batch of native growth in our own pandas code. Those are the next posts in this series. They needed NMT, class histograms and heap dumps taken off a job cluster, all of which have their own gotchas on Databricks.

The heap change still comes first. Until the heap stops paging, every other signal is noise: batch times, GC time, unresponsive events and "driver killed" all get worse together, and you can't tell which is cause and which is effect.

---

## What I check now, in order

When a long-running Databricks driver dies with "ran out of memory or exhausted other resources":

**0. Make sure the logs survive the cluster.** Every step below reads a file that lives on the driver's local disk: stderr, the GC log in stdout, the Spark event log. On a job cluster that disk goes away when the cluster does. The UI will show you the tail of the last log, but you can't grep two weeks of rolled GC logs through a browser. Turn on cluster log delivery before you need it:

```yaml
job_clusters:
  - job_cluster_key: driver
    new_cluster:
      cluster_log_conf:
        volumes:
          destination: /Volumes/ops/logs/cluster_logs
```

Databricks copies `driver/` (stdout, stderr, log4j) and `eventlog/` there every few minutes, under a folder named after the cluster ID. Every chart in this post came from those files.

One trap: if the job's identity can't write to that volume, delivery fails silently. The run still goes green and the folder never appears. I lost a test run on a shadow job that way. The only place the error shows up is `cluster_log_status.last_exception` in `databricks clusters get <cluster-id>`, so check it once on the first run.

**1. How did it actually die?** Read the last lines of the driver's stderr.

- `Hard killed Driver ... after unresponsive for 300 seconds` means the watchdog killed it, usually during a long GC.
- `Killed` with no "Hard killed" line before it means the kernel OOM killer.
- A real `java.lang.OutOfMemoryError` means the heap or direct memory ran out. That's a different problem, and it isn't what this post is about.

**2. Is the live heap floor rising?** The GC log is in the driver's stdout files. Pull out the full GCs:

```python
import re

# the cause can itself contain parentheses: "Pause Full (System.gc())"
FULL_GC = re.compile(r"Pause Full \(([^()]*(?:\(\))?)\) (\d+)M->(\d+)M(?:\(\d+M\))? ([\d.]+)ms")

def full_gcs(lines):
    for line in lines:
        m = FULL_GC.search(line)
        if m:
            cause, before, after, ms = m.groups()
            yield cause, int(before), int(after), float(ms) / 1000
```

Group `after` by hour and take the minimum. That's the floor. If it's flat, it's not a heap leak. If the pause seconds climb while the floor stays flat, suspect paging.

**3. Is the node paging?** Hourly maximums from the system table:

```sql
SELECT date_trunc('hour', start_time) AS hour,
       max(mem_used_percent) AS mem_pct,
       max(mem_swap_percent) AS swap_pct,
       max(cpu_wait_percent) AS iowait_pct
FROM system.compute.node_timeline
WHERE cluster_id = :cluster_id AND driver
GROUP BY 1
ORDER BY 1
```

Swap that's high but steady is survivable. iowait spikes that line up with the full GCs from step 2 are the signature.

**4. Who's using the container?** Turn on process-tree metrics in the cluster's Spark config:

```
spark.executor.processTreeMetrics.enabled true
spark.executor.metrics.pollingInterval 30s
spark.eventLog.logStageExecutorMetrics true
```

On a single node the driver is the executor. Every `SparkListenerTaskEnd` in the event log then carries `ProcessTreeJVMRSSMemory`, `ProcessTreePythonRSSMemory` and `ProcessTreeOtherRSSMemory`. That gives you JVM against Python without logging in to the box.

**5. Only then: NMT, class histograms, heap dumps.** They're worth it, but only once the driver isn't paging. Before that, every measurement includes the cost of reading pages back from swap.

To answer the question I asked on the Databricks forum last month, when do you stop looking and add memory? If full GCs are slow while the live heap is flat and iowait spikes during them, more heap makes it worse. Make the heap smaller, and give the space to everything else that has to fit in the container.

---

The memory probe, the GC parser, the SQL and a test that counts scans in a physical plan are on GitHub: [databricks-driver-memory-profiling](https://github.com/kirankbs/databricks-driver-memory-profiling). Next in the series: "One DataFrame, twenty scans", the scan fix from the table above, and what it was doing to the heap.
