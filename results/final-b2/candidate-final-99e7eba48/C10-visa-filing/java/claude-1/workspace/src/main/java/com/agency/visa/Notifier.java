package com.agency.visa;

/** Notification boundary. The key makes repeated sends one notification. */
public interface Notifier {
    void notifyStaff(String key, String message);

    void notifyTraveler(String key, VisaApplicationFlow.Traveler traveler, String message);
}
