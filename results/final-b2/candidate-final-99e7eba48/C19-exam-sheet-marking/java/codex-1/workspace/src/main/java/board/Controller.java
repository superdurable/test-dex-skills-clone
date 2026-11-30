package board;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import java.time.Duration;
import java.util.Arrays;
import java.util.List;
import java.util.Scanner;
import java.util.concurrent.atomic.AtomicReference;

/** Minimal interactive controller and Worker, using one local Dex Server. */
public final class Controller {
    public static void main(String[] args) throws Exception {
        String address=args.length==0 ? "127.0.0.1:8801" : args[0];
        AtomicReference<Client> reference=new AtomicReference<>();
        GradingFlow grading=new GradingFlow(reference::get);
        SessionFlow session=new SessionFlow(reference::get,grading);
        Registry registry=new Registry(List.<Flow<?>>of(session,grading));
        try(BlobCache cache=BlobCache.open(new BlobCacheConfig(".home/cache",1L<<30)); Client client=new Client(registry,cache,new ClientOptions(address)); Worker worker=new Worker(registry,cache,WorkerOptions.newBuilder().serverAddress(address).pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(64).reservedRpcTasks(8).build()).build())) {
            reference.set(client);
            Thread thread=new Thread(worker::start,"dex-worker"); thread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                System.out.println("Commands: start SESSION GRADE... | send SESSION GRADE | session SESSION | grade GRADE | quit");
                Scanner scanner=new Scanner(System.in);
                while(scanner.hasNextLine()) {
                    String[] p=scanner.nextLine().trim().split("\\s+");
                    try {
                        if(p[0].equals("quit")) break;
                        switch(p[0]) {
                            case "start" -> {
                                if(p.length<3) throw new IllegalArgumentException("start SESSION GRADE...");
                                String[] batch=Arrays.copyOfRange(p,2,p.length);
                                if(batch.length>2000 || Arrays.stream(batch).distinct().count()!=batch.length) throw new IllegalArgumentException("batch must contain at most 2000 unique grades");
                                String id="session-"+p[1];
                                String run=client.startFlow(session,id,new SessionFlow.Batch(batch),StartFlowOptions.newBuilder().idReusePolicy(IdReusePolicy.DISALLOW).build());
                                System.out.println("STARTED " + id + " " + run);
                            }
                            case "send" -> {
                                if(p.length!=3) throw new IllegalArgumentException("send SESSION GRADE");
                                SessionFlow stub=client.newRpcStub(SessionFlow.class,"session-"+p[1]);
                                try { System.out.println(client.invokeRPC(stub::submitSheet,p[2])); }
                                catch(FlowNotActiveOrNotFoundException closed) { System.out.println("CLOSED_OR_UNKNOWN"); }
                            }
                            case "session" -> {
                                if(p.length!=2) throw new IllegalArgumentException("session SESSION");
                                String id="session-"+p[1];
                                System.out.println(client.getAttributes(id,session.counts).get(session.counts).orElse(null));
                                System.out.println(client.describeFlow(id).getStatus());
                            }
                            case "grade" -> {
                                if(p.length!=2) throw new IllegalArgumentException("grade GRADE");
                                String id="grading-"+p[1];
                                System.out.println("score="+client.getAttributes(id,grading.score).get(grading.score).orElse(null));
                                System.out.println(client.describeFlow(id).getStatus());
                            }
                            default -> System.out.println("Unknown command");
                        }
                    } catch(Exception failure) { System.out.println("ERROR " + failure); }
                }
            } finally { worker.close(); thread.join(); }
        }
    }
}
