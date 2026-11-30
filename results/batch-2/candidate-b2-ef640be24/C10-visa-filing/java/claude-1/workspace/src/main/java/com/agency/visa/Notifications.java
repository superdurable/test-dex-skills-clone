package com.agency.visa;

import com.agency.visa.VisaApplicationFlow.Traveler;

/** Notifications to staff and travelers. Each call carries a key so repeats send one message. */
public interface Notifications {
    void notifyStaff(String idempotencyKey, String message);

    void notifyTraveler(String idempotencyKey, Traveler traveler, String message);
}
