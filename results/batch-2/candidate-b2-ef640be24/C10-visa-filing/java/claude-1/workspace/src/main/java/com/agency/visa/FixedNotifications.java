package com.agency.visa;

import com.agency.visa.VisaApplicationFlow.Traveler;

/** Stand-in notifications that send nothing. */
public class FixedNotifications implements Notifications {
    @Override
    public void notifyStaff(String idempotencyKey, String message) {
    }

    @Override
    public void notifyTraveler(String idempotencyKey, Traveler traveler, String message) {
    }
}
