package example.visafiling;

import java.util.HashSet;
import java.util.Set;

/** Stands in for staff and traveler notifications; a repeated key sends nothing new. */
public class FakeNotificationService {
    private final Set<String> sentKeys = new HashSet<>();

    public void notifyStaff(final String notificationKey, final String message) {
        sendOnce(notificationKey, "staff: " + message);
    }

    public void notifyTraveler(final String notificationKey, final String traveler, final String message) {
        sendOnce(notificationKey, traveler + ": " + message);
    }

    private synchronized void sendOnce(final String notificationKey, final String text) {
        if (sentKeys.add(notificationKey)) {
            System.out.println(text);
        }
    }
}
