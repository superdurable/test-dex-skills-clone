package shelter;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.Scanner;
import java.util.concurrent.atomic.AtomicReference;

/** A small interactive controller. Commands are documented in README.md. */
public final class Main {
    public static void main(String[] args) throws Exception {
        String address = args.length == 0 ? "localhost:7233" : args[0];
        AtomicReference<Client> ref = new AtomicReference<>();
        HomeVisitFlow visits = new HomeVisitFlow(ref::get);
        AdoptionFlow applications = new AdoptionFlow(ref::get, () -> visits);
        Registry registry = new Registry(List.<Flow<?>>of(applications, visits));
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-cache", 1L << 28));
             Client client = new Client(registry, cache, new ClientOptions(address));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build())) {
            ref.set(client);
            Thread thread = new Thread(worker::start, "dex-worker");
            thread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                System.out.println("Ready. Type help for commands.");
                Scanner scanner = new Scanner(System.in);
                while (scanner.hasNextLine()) {
                    String line = scanner.nextLine().trim();
                    if (line.isEmpty()) continue;
                    String[] p = line.split("\\s+");
                    try {
                        switch (p[0]) {
                            case "start" -> {
                                require(p, 5); var a = new AdoptionFlow.Application(p[1],p[2],p[3],p[4]);
                                client.startFlow(applications,Ids.application(p[1]),a,Ids.options(a));
                                System.out.println(Ids.application(p[1]));
                            }
                            case "start-visit" -> {
                                require(p, 2); var v = new HomeVisitFlow.Visit(p[1],null);
                                client.startFlow(visits,Ids.visit(p[1]),v,Ids.options(v));
                                System.out.println(Ids.visit(p[1]));
                            }
                            case "check-visit" -> { require(p,2); client.invokeRPC(client.newRpcStub(HomeVisitFlow.class,Ids.visit(p[1]))::checkVisit,"check"); System.out.println("accepted"); }
                            case "withdraw" -> { require(p,2); client.invokeRPC(client.newRpcStub(AdoptionFlow.class,Ids.application(p[1]))::withdrawApplication,"withdrawn"); System.out.println("accepted"); }
                            case "decide" -> { require(p,3); if (!p[2].equals("approve") && !p[2].equals("decline")) throw new IllegalArgumentException("use approve or decline"); client.invokeRPC(client.newRpcStub(AdoptionFlow.class,Ids.application(p[1]))::decideApplication,p[2].equals("approve")); System.out.println("accepted"); }
                            case "application" -> { require(p,2); var v = client.getAttributes(Ids.application(p[1]),AdoptionFlow.application,AdoptionFlow.state,AdoptionFlow.stoppedVisit); System.out.println("application="+v.get(AdoptionFlow.application)+" state="+v.get(AdoptionFlow.state)+" stoppedVisit="+v.get(AdoptionFlow.stoppedVisit)); }
                            case "visit" -> { require(p,2); var v=client.getAttributes(Ids.visit(p[1]),HomeVisitFlow.visit,HomeVisitFlow.state); System.out.println("visit="+v.get(HomeVisitFlow.visit)+" state="+v.get(HomeVisitFlow.state)+" execution="+client.describeFlow(Ids.visit(p[1]))); }
                            case "stop-visit" -> { require(p,2); client.stopFlow(Ids.visit(p[1]),new StopFlowOptions(StopType.CANCEL,"stopped by visit team")); System.out.println("stopped"); }
                            case "help" -> System.out.println("start APP APPLICANT ANIMAL VISIT | start-visit VISIT | check-visit VISIT | withdraw APP | decide APP approve|decline | application APP | visit VISIT | stop-visit VISIT | quit");
                            case "quit" -> { return; }
                            default -> System.out.println("Unknown command; type help.");
                        }
                    } catch (RuntimeException e) { System.err.println(e.getClass().getSimpleName()+": "+e.getMessage()); }
                }
            } finally { worker.close(); thread.join(); }
        }
    }
    private static void require(String[] p, int count) { if (p.length != count) throw new IllegalArgumentException("wrong number of arguments; type help"); }
}
