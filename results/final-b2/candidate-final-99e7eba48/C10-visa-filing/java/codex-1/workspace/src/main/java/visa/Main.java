package visa;
import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
/** Starts a Worker; integrate VisaController into a trusted transport. */
public final class Main {
    public static void main(String[] args) throws Exception {
        String address=args.length>0?args[0]:"127.0.0.1:8801";
        VisaFlow flow=new VisaFlow(); Registry registry=new Registry(List.<Flow<?>>of(flow));
        BlobCache cache=BlobCache.open(new BlobCacheConfig(".dex-cache",1L<<30));
        Client client=new Client(registry,cache,new ClientOptions(address)); flow.setClient(client);
        Worker worker=new Worker(registry,cache,WorkerOptions.newBuilder().serverAddress(address).pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build());
        Thread thread=new Thread(worker::start,"dex-worker"); thread.start();
        try { worker.waitPullRegistered(Duration.ofSeconds(30)); System.out.println("Worker ready; VisaController is available to the embedding application."); thread.join(); }
        finally { worker.close(); thread.join(); client.close(); cache.close(); }
    }
}
